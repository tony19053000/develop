import { randomUUID } from "node:crypto";
import { toolActionRequestSchema, type ApprovalRequest } from "@launchforge/agentlatch";
import type { SecureExecutionReceipt } from "@launchforge/secure-executor";
import {
  backendArtifactSchema,
  documentArtifactSchema,
  foxitESignPackageSchema,
  type LaunchProject
} from "@launchforge/shared";
import type { AppContext } from "../context.js";
import { ApiError } from "../errors.js";
import { foxitGeneratedDocumentsResultSchema, storeGeneratedPdf } from "./documents.js";

export type FullLaunchStatus = "completed" | "paused_for_approval" | "human_action_required";

export interface FullLaunchStep {
  id: string;
  status: "complete" | "skipped" | "paused";
  message: string;
}

export interface FullLaunchResult {
  httpStatus: 200 | 202;
  project: LaunchProject;
  status: FullLaunchStatus;
  steps: FullLaunchStep[];
  approvals: ApprovalRequest[];
  receipts: SecureExecutionReceipt[];
  /**
   * Single-use approval tokens for approvals this run created, keyed by approval id.
   * Returned to the authenticated caller rather than embedded in the approval URL, so the
   * token never lands in browser history, referrer headers, or access logs.
   */
  tokens: Record<string, string>;
}

/**
 * Runs every application agent in dependency order for one launch project.
 *
 * The run is resumable and idempotent: completed stages are reused rather than repeated,
 * and it stops at each boundary a human owns - a pending Xano approval, and the human-only
 * eSign signature - rather than working around it.
 */
export async function runFullLaunch(ctx: AppContext, projectId: string): Promise<FullLaunchResult> {
  const steps: FullLaunchStep[] = [];
  const createdApprovals: ApprovalRequest[] = [];
  const receipts: SecureExecutionReceipt[] = [];
  const tokens: Record<string, string> = {};

    let project = await ctx.projects.findById(projectId);

    if (!project) {
      throw new ApiError(404, "Project not found.");
    }

    ctx.publishEvent({
      projectId: project.id,
      agent: "orchestrator",
      level: "info",
      message: "Full multi-agent orchestration started."
    });

    if (!project.marketResearch) {
      const research = await ctx.marketBrand.research({
        projectId: project.id,
        idea: project.idea
      });
      project = await ctx.projects.saveMarketResearch(project.id, research);
      steps.push({ id: "market-research", status: "complete", message: `Brand direction created: ${research.brand.name}.` });
      ctx.publishEvent({
        projectId: project.id,
        agent: "market_brand",
        level: "success",
        message: `Full orchestration completed Market & Brand for ${research.brand.name}.`
      });
    } else {
      steps.push({ id: "market-research", status: "skipped", message: "Existing market research reused." });
    }

    if (!project.domainResearch) {
      const research = await ctx.domain.research({
        projectId: project.id,
        idea: project.idea,
        ...(project.marketResearch ? { marketResearch: project.marketResearch } : {})
      });
      project = await ctx.projects.saveDomainResearch(project.id, research);
      steps.push({
        id: "domain-research",
        status: "complete",
        message: research.recommendedDomain
          ? `Recommended domain ${research.recommendedDomain.domainName}.`
          : "Domain research completed without a purchasable recommendation."
      });
      ctx.publishEvent({
        projectId: project.id,
        agent: "domain",
        level: "success",
        message: "Full orchestration completed domain research."
      });
    } else {
      steps.push({ id: "domain-research", status: "skipped", message: "Existing domain research reused." });
    }

    if (!project.websiteArtifact) {
      const artifact = await ctx.websiteProduct.generate({
        projectId: project.id,
        idea: project.idea,
        ...(project.marketResearch ? { marketResearch: project.marketResearch } : {}),
        ...(project.domainResearch ? { domainResearch: project.domainResearch } : {})
      });
      project = await ctx.projects.saveWebsiteArtifact(project.id, artifact);
      steps.push({ id: "website-foundation", status: "complete", message: `Website generated for ${artifact.productName}.` });
      ctx.publishEvent({
        projectId: project.id,
        agent: "website",
        level: "success",
        message: "Full orchestration generated the product website."
      });
    } else {
      steps.push({ id: "website-foundation", status: "skipped", message: "Existing website artifact reused." });
    }

    if (!project.backendArtifact) {
      const artifact = await ctx.backend.plan({
        projectId: project.id,
        idea: project.idea,
        ...(project.marketResearch ? { marketResearch: project.marketResearch } : {}),
        ...(project.websiteArtifact ? { websiteArtifact: project.websiteArtifact } : {})
      });
      project = await ctx.projects.saveBackendArtifact(project.id, artifact);
      steps.push({ id: "backend-foundation", status: "complete", message: `Backend plan created for ${artifact.productName}.` });
    } else {
      steps.push({ id: "backend-foundation", status: "skipped", message: "Existing backend artifact reused." });
    }

    const backendArtifact = project.backendArtifact;

    if (!backendArtifact) {
      throw new ApiError(409, "Backend artifact is required before Xano provisioning.");
    }

    if (backendArtifact.mode !== "provisioned") {
      const actionRequest = toolActionRequestSchema.parse({
        projectId: project.id,
        requestedBy: "backend",
        actionType: "xano.provisionBackend",
        resource: `${backendArtifact.productName} API`,
        payload: backendArtifact,
        reason: `Approve Xano backend provisioning for ${backendArtifact.productName}.`
      });
      const decision = ctx.agentLatch.evaluate(actionRequest);
      await ctx.recordPolicyDecision(actionRequest, decision);
      const projectId = project.id;
      // A consumed approval has already authorized one execution and can never authorize
      // another, so it is not reusable here: orchestration requests a fresh human
      // approval instead of failing permanently.
      const existingApproval = (await ctx.approvals.list(projectId)).find(
        (approval) =>
          approval.projectId === projectId &&
          approval.actionRequest.actionType === "xano.provisionBackend" &&
          approval.status !== "rejected" &&
          approval.status !== "consumed"
      );

      if (!existingApproval) {
        const { approval, token } = await ctx.approvals.create({
          actionRequest,
          decision,
          webOrigin: ctx.config.WEB_ORIGIN,
          tokenSecret: ctx.config.APPROVAL_TOKEN_SECRET
        });
        createdApprovals.push(approval);
        tokens[approval.id] = token;
        await notifyApprover(ctx, approval, token);
        await ctx.recordApprovalAudit(approval, "created");
        project = await ctx.projects.markApprovalPending(project.id);
        steps.push({
          id: "xano-provisioning",
          status: "paused",
          message: "Xano provisioning approval was created. Full orchestration will resume after approval."
        });
        ctx.publishEvent({
          projectId: project.id,
          agent: "agentlatch",
          level: "warning",
          message: "Full orchestration paused for Xano backend provisioning approval."
        });
        return {
          httpStatus: 202,
          project,
          status: "paused_for_approval",
          steps,
          approvals: createdApprovals,
          receipts,
          tokens
        };
      }

      if (existingApproval.status === "pending") {
        project = await ctx.projects.markApprovalPending(project.id);
        steps.push({
          id: "xano-provisioning",
          status: "paused",
          message: "Waiting for existing Xano provisioning approval."
        });
        return {
          httpStatus: 202,
          project,
          status: "paused_for_approval",
          steps,
          approvals: [existingApproval],
          receipts,
          tokens
        };
      }

      if (existingApproval.status !== "approved") {
        throw new ApiError(409, `Xano provisioning approval is ${existingApproval.status}.`);
      }

      // Claims the approval before the sponsor call, so a resumed orchestration cannot
      // re-provision against an approval that has already been spent.
      const claimedApproval = await ctx.approvals.consume(existingApproval.id, "xano.provisionBackend");
      const plannedArtifact = backendArtifactSchema.parse(claimedApproval.actionRequest.payload);
      const receipt = await ctx.secureExecutor.execute({
        request: claimedApproval.actionRequest,
        approval: claimedApproval.decision,
        operation: async (context) => {
          const xano = ctx.createXanoClient(await context.getSecret("XANO_API_KEY"));
          const provisioning = await xano.provisionBackend({
            productName: plannedArtifact.productName,
            apiGroupName: `${plannedArtifact.productName}-${projectId.slice(0, 8)} API`,
            tables: plannedArtifact.tables.map((t) => ({
              ...t,
              name: `${t.name}_${projectId.slice(0, 8)}`
            })),
            endpoints: plannedArtifact.endpoints
          });
          const provisionedArtifact = backendArtifactSchema.parse({
            ...plannedArtifact,
            mode: "provisioned",
            provisioning,
            updatedAt: new Date().toISOString()
          });

          await ctx.projects.saveBackendArtifact(projectId, provisionedArtifact);

          return {
            provisioned: true,
            productName: provisionedArtifact.productName,
            workspaceId: provisioning.workspaceId,
            apiGroup: provisioning.apiGroup,
            tables: provisioning.tables,
            endpoints: provisioning.endpoints
          };
        }
      });
      receipts.push(receipt);
      await ctx.recordReceiptAudit(receipt, project.id, `${plannedArtifact.productName} API`);
      project = (await ctx.projects.findById(project.id)) ?? project;
      steps.push({ id: "xano-provisioning", status: "complete", message: "Approved Xano backend provisioning executed." });
    } else {
      steps.push({ id: "xano-provisioning", status: "skipped", message: "Existing provisioned backend reused." });
    }

    if (!project.deploymentRecord || project.deploymentRecord.status !== "healthy") {
      if (!project.websiteArtifact) {
        throw new ApiError(409, "Website artifact is required before deployment.");
      }

      const deployment = await ctx.deployments.deployWebsite({
        projectId: project.id,
        artifact: project.websiteArtifact,
        baseUrl: `http://localhost:${ctx.config.API_PORT}`
      });
      project = await ctx.projects.saveDeploymentRecord(project.id, deployment);
      steps.push({ id: "deployment-system", status: "complete", message: `Deployment healthy at ${deployment.url}.` });
    } else {
      steps.push({ id: "deployment-system", status: "skipped", message: "Existing healthy deployment reused." });
    }

    if (!project.documentArtifact || project.documentArtifact.status !== "generated") {
      const preparedArtifact = await ctx.document.prepare({
        projectId: project.id,
        idea: project.idea,
        ...(project.marketResearch ? { marketResearch: project.marketResearch } : {}),
        ...(project.domainResearch ? { domainResearch: project.domainResearch } : {}),
        ...(project.websiteArtifact ? { websiteArtifact: project.websiteArtifact } : {}),
        ...(project.backendArtifact ? { backendArtifact: project.backendArtifact } : {}),
        ...(project.deploymentRecord ? { deploymentRecord: project.deploymentRecord } : {})
      });

      if (!preparedArtifact.validation.passed) {
        throw new ApiError(409, "Prepared documents failed validation.");
      }

      const actionRequest = toolActionRequestSchema.parse({
        projectId: project.id,
        requestedBy: "document",
        actionType: "foxit.generateDocument",
        resource: `${preparedArtifact.productName} founder documents`,
        payload: preparedArtifact,
        reason: `Generate founder business PDF documents for ${preparedArtifact.productName}.`
      });
      const decision = ctx.agentLatch.evaluate(actionRequest);
      await ctx.recordPolicyDecision(actionRequest, decision);
      const receipt = await ctx.secureExecutor.execute({
        request: actionRequest,
        approval: decision,
        operation: async (context) => {
          const foxit = ctx.createFoxitClient({
            ...(ctx.config.FOXIT_API_KEY ? { apiKey: await context.getSecret("FOXIT_API_KEY") } : {}),
            ...(ctx.config.FOXIT_CLIENT_SECRET ? { clientSecret: await context.getSecret("FOXIT_CLIENT_SECRET") } : {})
          });
          const generatedDocuments = [];

          for (const sourceDocument of preparedArtifact.documents) {
            const generated = await foxit.generateDocument({
              title: sourceDocument.title,
              fileName: sourceDocument.fileName,
              markdown: sourceDocument.markdown,
              templateKey: sourceDocument.type,
              data: {
                projectId: preparedArtifact.projectId,
                productName: preparedArtifact.productName,
                documentType: sourceDocument.type
              }
            });
            const storedDownloadUrl = generated.base64FileString
              ? await storeGeneratedPdf({
                  documentsRoot: ctx.documentsRoot,
                  projectId: preparedArtifact.projectId,
                  fileName: sourceDocument.fileName,
                  base64FileString: generated.base64FileString,
                  baseUrl: `http://localhost:${ctx.config.API_PORT}`
                })
              : generated.downloadUrl;
            generatedDocuments.push({
              sourceDocumentId: sourceDocument.id,
              foxitDocumentId: generated.id,
              ...(storedDownloadUrl ? { downloadUrl: storedDownloadUrl } : {}),
              size: generated.size ?? Buffer.byteLength(generated.base64FileString ?? "", "base64")
            });
          }

          return {
            generated: true,
            productName: preparedArtifact.productName,
            documents: generatedDocuments
          };
        }
      });
      receipts.push(receipt);
      await ctx.recordReceiptAudit(receipt, project.id, `${preparedArtifact.productName} founder documents`);
      const generationResult = foxitGeneratedDocumentsResultSchema.parse(receipt.result);
      const generatedArtifact = documentArtifactSchema.parse({
        ...preparedArtifact,
        status: "generated",
        receiptId: receipt.id,
        documents: preparedArtifact.documents.map((sourceDocument) => {
          const generated = generationResult.documents.find((item) => item.sourceDocumentId === sourceDocument.id);
          return {
            ...sourceDocument,
            ...(generated ? { foxitDocumentId: generated.foxitDocumentId } : {}),
            ...(generated?.downloadUrl ? { downloadUrl: generated.downloadUrl } : {}),
            ...(generated?.size !== undefined ? { size: generated.size } : {})
          };
        }),
        updatedAt: new Date().toISOString()
      });
      project = await ctx.projects.saveDocumentArtifact(project.id, generatedArtifact);
      steps.push({ id: "document-foundation", status: "complete", message: "Founder documents generated through Foxit." });
    } else {
      steps.push({ id: "document-foundation", status: "skipped", message: "Existing generated documents reused." });
    }

    if (!project.foxitESignPackage) {
      const generatedDocuments = project.documentArtifact?.documents.filter((sourceDocument) => sourceDocument.downloadUrl) ?? [];

      if (generatedDocuments.length === 0 || !project.documentArtifact) {
        throw new ApiError(409, "Generated PDF download URLs are required before eSign preparation.");
      }

      const now = new Date().toISOString();
      const esignPackage = foxitESignPackageSchema.parse({
        id: randomUUID(),
        projectId: project.id,
        productName: project.documentArtifact.productName,
        status: "human_action_required",
        humanOnly: true,
        documents: generatedDocuments.map((sourceDocument) => ({
          documentId: sourceDocument.id,
          title: sourceDocument.title,
          fileName: sourceDocument.fileName,
          downloadUrl: sourceDocument.downloadUrl
        })),
        signer: {
          role: "Founder",
          permission: "FILL_FIELDS_AND_SIGN"
        },
        auditNote:
          "AI prepared Foxit eSign materials only. Sending, signing, and signer identity confirmation remain human-only.",
        preparedAt: now,
        updatedAt: now
      });
      project = await ctx.projects.saveFoxitESignPackage(project.id, esignPackage);
      steps.push({ id: "esign-preparation", status: "complete", message: "Foxit eSign package prepared for human action." });
    } else {
      steps.push({ id: "esign-preparation", status: "skipped", message: "Existing eSign package reused." });
    }

    ctx.publishEvent({
      projectId: project.id,
      agent: "orchestrator",
      level: "success",
      message: "Full multi-agent orchestration reached the human eSign boundary."
    });

    return {
      httpStatus: 200,
      project,
      status: "human_action_required",
      steps,
      approvals: createdApprovals,
      receipts,
      tokens
    };
}

/**
 * Emails the approval request to the configured approver.
 *
 * Delivery is best-effort by design: a mail failure must not abort a launch that is
 * otherwise correctly paused, because the approval is already recorded and remains
 * actionable from the dashboard. The failure is written to the audit log so it is visible.
 */
async function notifyApprover(ctx: AppContext, approval: ApprovalRequest, token: string): Promise<void> {
  const recipient = ctx.config.APPROVAL_NOTIFICATION_EMAIL ?? ctx.config.DEFAULT_SIGNER_EMAIL;

  if (!recipient) {
    return;
  }

  try {
    const notification = await ctx.notifications.sendApprovalRequest({ approval, token, recipient });

    await ctx.audits.record({
      projectId: approval.projectId,
      type: "approval_created",
      severity: "info",
      actor: "notifications",
      action: "approval.notification_sent",
      resource: approval.actionRequest.resource,
      metadata: {
        approvalId: approval.id,
        transport: ctx.notifications.transport,
        recipient: notification.to
      }
    });
  } catch (error) {
    await ctx.audits.record({
      projectId: approval.projectId,
      type: "approval_created",
      severity: "warning",
      actor: "notifications",
      action: "approval.notification_failed",
      resource: approval.actionRequest.resource,
      metadata: {
        approvalId: approval.id,
        transport: ctx.notifications.transport,
        error: error instanceof Error ? error.message : "Unknown notification failure."
      }
    });
  }
}
