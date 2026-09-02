import { randomUUID } from "node:crypto";
import type { Express } from "express";
import { toolActionRequestSchema } from "@launchforge/agentlatch";
import {
  FoxitESignConfigurationError,
  FoxitESignRequestError
} from "@launchforge/integrations";
import { foxitESignPackageSchema } from "@launchforge/shared";
import type { AppContext } from "../context.js";
import { ApiError } from "../errors.js";
import { readPreparedPdf } from "../services/documents.js";
import {
  mapApprovalError,
  mapFoxitESignStatus,
  refreshESignStatusSchema,
  updateESignStatusSchema
} from "./helpers.js";

export function registerESignRoutes(app: Express, ctx: AppContext): void {
  app.post("/api/projects/:projectId/esign/prepare", async (request, response, next) => {
    try {
      const existingProject = await ctx.projects.findById(request.params.projectId);

      if (!existingProject) {
        throw new ApiError(404, "Project not found.");
      }

      if (!existingProject.documentArtifact || existingProject.documentArtifact.status !== "generated") {
        throw new ApiError(409, "Generated Foxit documents are required before eSign preparation.");
      }

      const generatedDocuments = existingProject.documentArtifact.documents.filter((sourceDocument) => sourceDocument.downloadUrl);

      if (generatedDocuments.length === 0) {
        throw new ApiError(409, "At least one generated PDF download URL is required for eSign preparation.");
      }

      const now = new Date().toISOString();
      const esignPackage = foxitESignPackageSchema.parse({
        id: randomUUID(),
        projectId: existingProject.id,
        productName: existingProject.documentArtifact.productName,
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
      const project = await ctx.projects.saveFoxitESignPackage(existingProject.id, esignPackage);

      ctx.publishEvent({
        projectId: project.id,
        agent: "document",
        level: "warning",
        message: "Foxit eSign package prepared. Human action is required before any envelope can be sent."
      });

      response.json({ project, esignPackage });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/projects/:projectId/esign/send-attempt", async (request, response, next) => {
    try {
      const existingProject = await ctx.projects.findById(request.params.projectId);

      if (!existingProject) {
        throw new ApiError(404, "Project not found.");
      }

      if (!existingProject.foxitESignPackage) {
        throw new ApiError(409, "Foxit eSign package is required before send evaluation.");
      }

      const actionRequest = toolActionRequestSchema.parse({
        projectId: existingProject.id,
        requestedBy: "document",
        actionType: "foxit.sendForSignature",
        resource: `${existingProject.foxitESignPackage.productName} eSign envelope`,
        payload: existingProject.foxitESignPackage,
        reason: "Attempt to send a Foxit eSign envelope for signature."
      });
      const decision = ctx.agentLatch.evaluate(actionRequest);
      await ctx.recordPolicyDecision(actionRequest, decision);

      ctx.publishEvent({
        projectId: existingProject.id,
        agent: "agentlatch",
        level: "warning",
        message: `AgentLatch blocked ${actionRequest.actionType} as ${decision.decision}.`
      });

      response.status(409).json({
        error: "Foxit eSign send is human-only and cannot be executed by the AI agent.",
        decision
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/projects/:projectId/esign/envelope", async (request, response, next) => {
    try {
      const existingProject = await ctx.projects.findById(request.params.projectId);

      if (!existingProject) {
        throw new ApiError(404, "Project not found.");
      }

      if (!existingProject.foxitESignPackage) {
        throw new ApiError(409, "Foxit eSign package is required before envelope creation.");
      }

      const currentESignPackage = existingProject.foxitESignPackage;
      const signerEmail = currentESignPackage.signer.email ?? ctx.config.DEFAULT_SIGNER_EMAIL;

      if (!signerEmail) {
        throw new ApiError(
          400,
          "A signer email is required. Set it on the project's eSign package or configure DEFAULT_SIGNER_EMAIL."
        );
      }
      const selectedDocuments = currentESignPackage.documents.slice(0, 1);
      const documents = await Promise.all(
        selectedDocuments.map(async (sourceDocument) => ({
          fileName: sourceDocument.fileName,
          pdfBase64: (await readPreparedPdf({
            documentsRoot: ctx.documentsRoot,
            projectId: existingProject.id,
            downloadUrl: sourceDocument.downloadUrl
          })).toString("base64")
        }))
      );
      const actionRequest = toolActionRequestSchema.parse({
        projectId: existingProject.id,
        requestedBy: "document",
        actionType: "foxit.createESignEnvelope",
        resource: `${currentESignPackage.productName} eSign draft envelope`,
        payload: {
          documents: selectedDocuments.map((sourceDocument) => ({
            documentId: sourceDocument.documentId,
            fileName: sourceDocument.fileName
          })),
          signerEmail,
          sendNow: false,
          createEmbeddedSendingSession: true
        },
        reason: "Create a Foxit eSign draft envelope and embedded human preparation session without sending or signing."
      });
      const decision = ctx.agentLatch.evaluate(actionRequest);
      await ctx.recordPolicyDecision(actionRequest, decision);
      const receipt = await ctx.secureExecutor.execute({
        request: actionRequest,
        approval: decision,
        operation: async (context) => {
          const secretName = ctx.config.FOXIT_ESIGN_CLIENT_SECRET ? "FOXIT_ESIGN_CLIENT_SECRET" : "FOXIT_CLIENT_SECRET";
          const foxitESign = ctx.createFoxitESignClient(await context.getSecret(secretName));
          const created = await foxitESign.createEnvelope({
            folderName: `${currentESignPackage.productName} Founder Signature Package`,
            signer: {
              firstName: "Aayush",
              lastName: "Kumar",
              emailId: signerEmail,
              permission: "FILL_FIELDS_AND_SIGN"
            },
            documents,
            sendNow: false,
            createEmbeddedSendingSession: true
          });
          return {
            created: true,
            foxitEnvelopeId: created.envelopeId,
            status: created.status,
            embeddedSessionUrl: created.embeddedSessionUrl
          };
        }
      });
      await ctx.recordReceiptAudit(receipt, existingProject.id, `${currentESignPackage.productName} eSign draft envelope`);
      const esignPackage = foxitESignPackageSchema.parse({
        ...currentESignPackage,
        signer: {
          ...currentESignPackage.signer,
          email: signerEmail
        },
        foxitEnvelopeId: String(receipt.result.foxitEnvelopeId),
        ...(typeof receipt.result.embeddedSessionUrl === "string"
          ? { foxitEmbeddedSessionUrl: receipt.result.embeddedSessionUrl }
          : {}),
        status: "human_action_required",
        updatedAt: new Date().toISOString()
      });
      const project = await ctx.projects.saveFoxitESignPackage(existingProject.id, esignPackage);

      ctx.publishEvent({
        projectId: project.id,
        agent: "document",
        level: "warning",
        message: `Foxit eSign draft envelope ${esignPackage.foxitEnvelopeId} created. Human preparation/signing remains required.`
      });

      response.json({ project, esignPackage, receipt });
    } catch (error) {
      if (
        error instanceof FoxitESignConfigurationError ||
        error instanceof FoxitESignRequestError ||
        (error instanceof Error && error.message.includes("FOXIT_"))
      ) {
        next(new ApiError(424, error.message));
        return;
      }

      next(mapApprovalError(error));
    }
  });

  app.patch("/api/projects/:projectId/esign/status", async (request, response, next) => {
    try {
      const existingProject = await ctx.projects.findById(request.params.projectId);

      if (!existingProject) {
        throw new ApiError(404, "Project not found.");
      }

      if (!existingProject.foxitESignPackage) {
        throw new ApiError(409, "Foxit eSign package is required before status updates.");
      }

      const input = updateESignStatusSchema.parse(request.body);
      const esignPackage = foxitESignPackageSchema.parse({
        ...existingProject.foxitESignPackage,
        foxitEnvelopeId: input.foxitEnvelopeId,
        status: input.status,
        updatedAt: new Date().toISOString()
      });
      const project = await ctx.projects.saveFoxitESignPackage(existingProject.id, esignPackage);
      await ctx.audits.record({
        projectId: project.id,
        type: "security_boundary",
        severity: input.status === "executed" ? "success" : "info",
        actor: "document",
        action: "foxit.esign.status.recorded",
        resource: input.foxitEnvelopeId,
        decision: input.status,
        metadata: {
          humanOnly: esignPackage.humanOnly
        }
      });

      ctx.publishEvent({
        projectId: project.id,
        agent: "document",
        level: input.status === "executed" ? "success" : "info",
        message: `Foxit eSign envelope ${input.foxitEnvelopeId} status recorded as ${input.status}.`
      });

      response.json({ project, esignPackage });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/projects/:projectId/esign/status/refresh", async (request, response, next) => {
    try {
      const existingProject = await ctx.projects.findById(request.params.projectId);

      if (!existingProject) {
        throw new ApiError(404, "Project not found.");
      }

      if (!existingProject.foxitESignPackage) {
        throw new ApiError(409, "Foxit eSign package is required before status refresh.");
      }

      const input = refreshESignStatusSchema.parse(request.body ?? {});
      const envelopeId = input.foxitEnvelopeId ?? existingProject.foxitESignPackage.foxitEnvelopeId;

      if (!envelopeId) {
        throw new ApiError(409, "Foxit envelope id is required before status refresh.");
      }

      const actionRequest = toolActionRequestSchema.parse({
        projectId: existingProject.id,
        requestedBy: "document",
        actionType: "foxit.getEnvelopeStatus",
        resource: envelopeId,
        payload: { foxitEnvelopeId: envelopeId },
        reason: "Refresh read-only Foxit eSign envelope status."
      });
      const decision = ctx.agentLatch.evaluate(actionRequest);
      await ctx.recordPolicyDecision(actionRequest, decision);
      const receipt = await ctx.secureExecutor.execute({
        request: actionRequest,
        approval: decision,
        operation: async (context) => {
          const secretName = ctx.config.FOXIT_ESIGN_CLIENT_SECRET ? "FOXIT_ESIGN_CLIENT_SECRET" : "FOXIT_CLIENT_SECRET";
          const foxitESign = ctx.createFoxitESignClient(await context.getSecret(secretName));
          const status = await foxitESign.getEnvelopeStatus(envelopeId);
          return {
            refreshed: true,
            foxitEnvelopeId: status.envelopeId,
            status: status.status
          };
        }
      });
      await ctx.recordReceiptAudit(receipt, existingProject.id, envelopeId);
      const rawStatus = typeof receipt.result.status === "string" ? receipt.result.status : "shared";
      const mappedStatus = mapFoxitESignStatus(rawStatus);
      const esignPackage = foxitESignPackageSchema.parse({
        ...existingProject.foxitESignPackage,
        foxitEnvelopeId: String(receipt.result.foxitEnvelopeId ?? envelopeId),
        status: mappedStatus,
        updatedAt: new Date().toISOString()
      });
      const project = await ctx.projects.saveFoxitESignPackage(existingProject.id, esignPackage);

      ctx.publishEvent({
        projectId: project.id,
        agent: "document",
        level: "info",
        message: `Foxit eSign status refreshed as ${mappedStatus}.`
      });

      response.json({ project, esignPackage, receipt });
    } catch (error) {
      if (
        error instanceof FoxitESignConfigurationError ||
        error instanceof FoxitESignRequestError ||
        (error instanceof Error && error.message.includes("FOXIT_"))
      ) {
        next(new ApiError(424, error.message));
        return;
      }

      next(mapApprovalError(error));
    }
  });
}
