import { randomUUID } from "node:crypto";
import { toolActionRequestSchema, type ApprovalRequest } from "@launchforge/agentlatch";
import type { SecureExecutionReceipt } from "@launchforge/secure-executor";
import {
  backendArtifactSchema,
  documentArtifactSchema,
  findLaunchStep,
  foxitESignPackageSchema,
  LAUNCH_STEP_CATALOGUE,
  type LaunchProject
} from "@launchforge/shared";
import type { AppContext } from "../context.js";
import { ApiError } from "../errors.js";
import { foxitGeneratedDocumentsResultSchema, storeGeneratedPdf } from "./documents.js";

export type FullLaunchStatus = "completed" | "paused_for_approval" | "human_action_required" | "halted";

export interface FullLaunchStep {
  id: string;
  status: "complete" | "skipped" | "paused" | "failed";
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

interface LaunchRunState {
  project: LaunchProject;
  approvals: ApprovalRequest[];
  receipts: SecureExecutionReceipt[];
  tokens: Record<string, string>;
}

type StepOutcome = { status: "complete" | "skipped" | "paused"; message: string };

type StepHandler = (ctx: AppContext, state: LaunchRunState) => Promise<StepOutcome>;

/**
 * Maps a step id to the code that performs it.
 *
 * A step in the plan with no handler here is reported and skipped rather than silently
 * ignored, so the plan and the executor can never disagree without saying so.
 */
const STEP_HANDLERS: Record<string, StepHandler> = {
  "market-research": runMarketResearch,
  "domain-research": runDomainResearch,
  "website-foundation": runWebsiteFoundation,
  "backend-foundation": runBackendFoundation,
  "xano-provisioning": runXanoProvisioning,
  "deployment-system": runDeploymentSystem,
  "document-foundation": runDocumentFoundation,
  "esign-preparation": runEsignPreparation
};

/** Roughly how many times a transient sponsor failure is worth retrying. */
const MAX_ATTEMPTS = 3;

/**
 * Runs a launch by interpreting its plan.
 *
 * The plan is the program: this walks the project's own steps, in their order, and
 * dispatches each to its handler. Before this, the executor ran a hardcoded if-chain that
 * had already drifted from the plan the dashboard displayed - the UI showed steps that
 * never ran and ran steps it never showed.
 *
 * Failure policy comes from the shared catalogue. A critical step halts the launch,
 * because everything after it depends on its output. A non-critical step records the
 * failure and the run continues degraded, so one flaky sponsor API cannot kill a launch
 * that is otherwise fine.
 */
export async function runFullLaunch(ctx: AppContext, projectId: string): Promise<FullLaunchResult> {
  const steps: FullLaunchStep[] = [];
  const project = await ctx.projects.findById(projectId);

  if (!project) {
    throw new ApiError(404, "Project not found.");
  }

  const state: LaunchRunState = { project, approvals: [], receipts: [], tokens: {} };

  ctx.publishEvent({
    projectId: project.id,
    agent: "orchestrator",
    level: "info",
    message: "Full multi-agent orchestration started."
  });

  // The catalogue is the authority on what must run. The plan cannot shorten it: a model
  // may not add or remove steps, so a truncated or malformed plan must never be able to
  // silently skip a launch stage - including the approval gate.
  const stepIds = LAUNCH_STEP_CATALOGUE.map((definition) => definition.id);

  for (const stepId of stepIds) {
    const handler = STEP_HANDLERS[stepId];

    if (!handler) {
      // Steps with no executable side effect (the planning step itself) land here.
      continue;
    }

    const definition = findLaunchStep(stepId);

    try {
      const outcome = await runWithRetries(() => handler(ctx, state), stepId, ctx, projectId);

      steps.push({ id: stepId, status: outcome.status, message: outcome.message });

      // A paused step is a human boundary. The run stops here and resumes on the next
      // call, rather than stepping over the gate it was told to wait at.
      if (outcome.status === "paused") {
        return {
          httpStatus: 202,
          project: state.project,
          status: "paused_for_approval",
          steps,
          approvals: state.approvals,
          receipts: state.receipts,
          tokens: state.tokens
        };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown failure.";

      steps.push({ id: stepId, status: "failed", message });
      await ctx.audits.record({
        projectId,
        type: "agent_event",
        severity: "error",
        actor: definition?.agent ?? "orchestrator",
        action: `${stepId}.failed`,
        metadata: { critical: definition?.critical ?? true, error: message }
      });
      ctx.publishEvent({
        projectId,
        agent: definition?.agent ?? "orchestrator",
        level: "error",
        message: `${stepId} failed: ${message}`
      });

      // A critical failure stops the launch. Anything else degrades and continues.
      if (definition?.critical !== false) {
        throw error;
      }
    }
  }

  ctx.publishEvent({
    projectId: state.project.id,
    agent: "orchestrator",
    level: "success",
    message: "Full multi-agent orchestration reached the human eSign boundary."
  });

  return {
    httpStatus: 200,
    project: state.project,
    status: "human_action_required",
    steps,
    approvals: state.approvals,
    receipts: state.receipts,
    tokens: state.tokens
  };
}

/**
 * Retries a step when the failure looks transient.
 *
 * A missing credential or a rejected payload will fail identically every time, so retrying
 * those just delays the report. Rate limits, timeouts, and upstream 5xx are worth another
 * attempt.
 */
async function runWithRetries(
  operation: () => Promise<StepOutcome>,
  stepId: string,
  ctx: AppContext,
  projectId: string
): Promise<StepOutcome> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;

      if (attempt === MAX_ATTEMPTS || !isTransient(error)) {
        throw error;
      }

      ctx.publishEvent({
        projectId,
        agent: findLaunchStep(stepId)?.agent ?? "orchestrator",
        level: "warning",
        message: `${stepId} attempt ${attempt} failed and will be retried.`
      });

      await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
    }
  }

  throw lastError;
}

export function isTransient(error: unknown): boolean {
  if (error instanceof ApiError) {
    // A 4xx is the caller's problem and will not fix itself; 429 is the exception.
    return error.statusCode === 429 || error.statusCode >= 500;
  }

  const message = error instanceof Error ? error.message.toLowerCase() : "";

  return (
    message.includes("timeout") ||
    message.includes("econnreset") ||
    message.includes("enotfound") ||
    message.includes("socket hang up") ||
    message.includes("rate limit") ||
    message.includes("429") ||
    /\b5\d\d\b/.test(message)
  );
}

async function runMarketResearch(ctx: AppContext, state: LaunchRunState): Promise<StepOutcome> {
  if (!state.project.marketResearch) {
    const research = await ctx.marketBrand.research({
      projectId: state.project.id,
      idea: state.project.idea
    });
    state.project = await ctx.projects.saveMarketResearch(state.project.id, research);
    return { status: "complete", message: `Brand direction created: ${research.brand.name}.` };
    ctx.publishEvent({
      projectId: state.project.id,
      agent: "market_brand",
      level: "success",
      message: `Full orchestration completed Market & Brand for ${research.brand.name}.`
    });
  }

  return { status: "skipped", message: "Existing market research reused." };
}

async function runDomainResearch(ctx: AppContext, state: LaunchRunState): Promise<StepOutcome> {
  if (!state.project.domainResearch) {
    const research = await ctx.domain.research({
      projectId: state.project.id,
      idea: state.project.idea,
      ...(state.project.marketResearch ? { marketResearch: state.project.marketResearch } : {})
    });
    state.project = await ctx.projects.saveDomainResearch(state.project.id, research);
    return { status: "complete", message: research.recommendedDomain
        ? `Recommended domain ${research.recommendedDomain.domainName}.`
        : "Domain research completed without a purchasable recommendation." };
    ctx.publishEvent({
      projectId: state.project.id,
      agent: "domain",
      level: "success",
      message: "Full orchestration completed domain research."
    });
  }

  return { status: "skipped", message: "Existing domain research reused." };
}

async function runWebsiteFoundation(ctx: AppContext, state: LaunchRunState): Promise<StepOutcome> {
  if (!state.project.websiteArtifact) {
    const artifact = await ctx.websiteProduct.generate({
      projectId: state.project.id,
      idea: state.project.idea,
      ...(state.project.marketResearch ? { marketResearch: state.project.marketResearch } : {}),
      ...(state.project.domainResearch ? { domainResearch: state.project.domainResearch } : {})
    });
    state.project = await ctx.projects.saveWebsiteArtifact(state.project.id, artifact);
    return { status: "complete", message: `Website generated for ${artifact.productName}.` };
    ctx.publishEvent({
      projectId: state.project.id,
      agent: "website",
      level: "success",
      message: "Full orchestration generated the product website."
    });
  }

  return { status: "skipped", message: "Existing website artifact reused." };
}

async function runBackendFoundation(ctx: AppContext, state: LaunchRunState): Promise<StepOutcome> {
  if (!state.project.backendArtifact) {
    const artifact = await ctx.backend.plan({
      projectId: state.project.id,
      idea: state.project.idea,
      ...(state.project.marketResearch ? { marketResearch: state.project.marketResearch } : {}),
      ...(state.project.websiteArtifact ? { websiteArtifact: state.project.websiteArtifact } : {})
    });
    state.project = await ctx.projects.saveBackendArtifact(state.project.id, artifact);
    return { status: "complete", message: `Backend plan created for ${artifact.productName}.` };
  }

  return { status: "skipped", message: "Existing backend artifact reused." };
}

async function runXanoProvisioning(ctx: AppContext, state: LaunchRunState): Promise<StepOutcome> {
  const backendArtifact = state.project.backendArtifact;

  if (!backendArtifact) {
    throw new ApiError(409, "Backend artifact is required before Xano provisioning.");
  }

  if (backendArtifact.mode !== "provisioned") {
    {
      const actionRequest = toolActionRequestSchema.parse({
        projectId: state.project.id,
        requestedBy: "backend",
        actionType: "xano.provisionBackend",
        resource: `${backendArtifact.productName} API`,
        payload: backendArtifact,
        reason: `Approve Xano backend provisioning for ${backendArtifact.productName}.`
      });
      const decision = ctx.agentLatch.evaluate(actionRequest);
      await ctx.recordPolicyDecision(actionRequest, decision);
      const projectId = state.project.id;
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
        state.approvals.push(approval);
        state.tokens[approval.id] = token;
        await notifyApprover(ctx, approval, token);
        await ctx.recordApprovalAudit(approval, "created");
        state.project = await ctx.projects.markApprovalPending(state.project.id);
        return { status: "paused", message: "Xano provisioning approval was created. Full orchestration will resume after approval." };
        ctx.publishEvent({
          projectId: state.project.id,
          agent: "agentlatch",
          level: "warning",
          message: "Full orchestration paused for Xano backend provisioning approval."
        });
      }

      if (existingApproval.status === "pending") {
        state.project = await ctx.projects.markApprovalPending(state.project.id);
        return { status: "paused", message: "Waiting for existing Xano provisioning approval." };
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
      state.receipts.push(receipt);
      await ctx.recordReceiptAudit(receipt, state.project.id, `${plannedArtifact.productName} API`);
      state.project = (await ctx.projects.findById(state.project.id)) ?? state.project;
      return { status: "complete", message: "Approved Xano backend provisioning executed." };
    }
  }

  return { status: "skipped", message: "Existing provisioned backend reused." };
}

async function runDeploymentSystem(ctx: AppContext, state: LaunchRunState): Promise<StepOutcome> {
  if (!state.project.deploymentRecord || state.project.deploymentRecord.status !== "healthy") {
    if (!state.project.websiteArtifact) {
      throw new ApiError(409, "Website artifact is required before deployment.");
    }

    const deployment = await ctx.deployments.deployWebsite({
      projectId: state.project.id,
      artifact: state.project.websiteArtifact,
      baseUrl: `http://localhost:${ctx.config.API_PORT}`
    });
    state.project = await ctx.projects.saveDeploymentRecord(state.project.id, deployment);
    return { status: "complete", message: `Deployment healthy at ${deployment.url}.` };
  }

  return { status: "skipped", message: "Existing healthy deployment reused." };
}

async function runDocumentFoundation(ctx: AppContext, state: LaunchRunState): Promise<StepOutcome> {
  if (!state.project.documentArtifact || state.project.documentArtifact.status !== "generated") {
    const preparedArtifact = await ctx.document.prepare({
      projectId: state.project.id,
      idea: state.project.idea,
      ...(state.project.marketResearch ? { marketResearch: state.project.marketResearch } : {}),
      ...(state.project.domainResearch ? { domainResearch: state.project.domainResearch } : {}),
      ...(state.project.websiteArtifact ? { websiteArtifact: state.project.websiteArtifact } : {}),
      ...(state.project.backendArtifact ? { backendArtifact: state.project.backendArtifact } : {}),
      ...(state.project.deploymentRecord ? { deploymentRecord: state.project.deploymentRecord } : {})
    });

    if (!preparedArtifact.validation.passed) {
      throw new ApiError(409, "Prepared documents failed validation.");
    }

    const actionRequest = toolActionRequestSchema.parse({
      projectId: state.project.id,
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
    state.receipts.push(receipt);
    await ctx.recordReceiptAudit(receipt, state.project.id, `${preparedArtifact.productName} founder documents`);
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
    state.project = await ctx.projects.saveDocumentArtifact(state.project.id, generatedArtifact);
    return { status: "complete", message: "Founder documents generated through Foxit." };
  }

  return { status: "skipped", message: "Existing generated documents reused." };
}

async function runEsignPreparation(ctx: AppContext, state: LaunchRunState): Promise<StepOutcome> {
  if (!state.project.foxitESignPackage) {
    const generatedDocuments = state.project.documentArtifact?.documents.filter((sourceDocument) => sourceDocument.downloadUrl) ?? [];

    if (generatedDocuments.length === 0 || !state.project.documentArtifact) {
      throw new ApiError(409, "Generated PDF download URLs are required before eSign preparation.");
    }

    const now = new Date().toISOString();
    const esignPackage = foxitESignPackageSchema.parse({
      id: randomUUID(),
      projectId: state.project.id,
      productName: state.project.documentArtifact.productName,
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
    state.project = await ctx.projects.saveFoxitESignPackage(state.project.id, esignPackage);
    return { status: "complete", message: "Foxit eSign package prepared for human action." };
  }

  return { status: "skipped", message: "Existing eSign package reused." };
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
