import type { Express } from "express";
import { toolActionRequestSchema } from "@launchforge/agentlatch";
import { FoxitConfigurationError } from "@launchforge/integrations";
import { documentArtifactSchema } from "@launchforge/shared";
import type { AppContext } from "../context.js";
import { DeploymentError } from "../deployments.js";
import { ApiError } from "../errors.js";
import { foxitGeneratedDocumentsResultSchema, storeGeneratedPdf } from "../services/documents.js";
import { mapApprovalError } from "./helpers.js";

export function registerArtifactRoutes(app: Express, ctx: AppContext): void {
  app.post("/api/projects/:projectId/website", async (request, response, next) => {
    try {
      const existingProject = await ctx.projects.findById(request.params.projectId);

      if (!existingProject) {
        throw new ApiError(404, "Project not found.");
      }

      ctx.publishEvent({
        projectId: existingProject.id,
        agent: "website",
        level: "info",
        message: "Website/Product Agent started product site generation."
      });

      const artifact = await ctx.websiteProduct.generate({
        projectId: existingProject.id,
        idea: existingProject.idea,
        ...(existingProject.marketResearch ? { marketResearch: existingProject.marketResearch } : {}),
        ...(existingProject.domainResearch ? { domainResearch: existingProject.domainResearch } : {})
      });
      const project = await ctx.projects.saveWebsiteArtifact(existingProject.id, artifact);

      ctx.publishEvent({
        projectId: project.id,
        agent: "website",
        level: artifact.validation.passed ? "success" : "warning",
        message: artifact.validation.passed
          ? `Website artifact generated and validated for ${artifact.productName}.`
          : `Website artifact generated for ${artifact.productName}, but validation needs review.`
      });

      response.json({ project, artifact });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/projects/:projectId/backend/plan", async (request, response, next) => {
    try {
      const existingProject = await ctx.projects.findById(request.params.projectId);

      if (!existingProject) {
        throw new ApiError(404, "Project not found.");
      }

      ctx.publishEvent({
        projectId: existingProject.id,
        agent: "backend",
        level: "info",
        message: "Backend Agent started Xano backend planning."
      });

      const artifact = await ctx.backend.plan({
        projectId: existingProject.id,
        idea: existingProject.idea,
        ...(existingProject.marketResearch ? { marketResearch: existingProject.marketResearch } : {}),
        ...(existingProject.websiteArtifact ? { websiteArtifact: existingProject.websiteArtifact } : {})
      });
      const project = await ctx.projects.saveBackendArtifact(existingProject.id, artifact);

      ctx.publishEvent({
        projectId: project.id,
        agent: "backend",
        level: "success",
        message: `Backend plan created for ${artifact.productName}. Xano provisioning requires approval.`
      });

      response.json({ project, artifact });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/projects/:projectId/deployments", async (request, response, next) => {
    try {
      const existingProject = await ctx.projects.findById(request.params.projectId);

      if (!existingProject) {
        throw new ApiError(404, "Project not found.");
      }

      if (!existingProject.websiteArtifact) {
        throw new ApiError(409, "Website artifact is required before deployment.");
      }

      ctx.publishEvent({
        projectId: existingProject.id,
        agent: "deployment",
        level: "info",
        message: "Deployment System started local static deployment."
      });

      const deployment = await ctx.deployments.deployWebsite({
        projectId: existingProject.id,
        artifact: existingProject.websiteArtifact,
        baseUrl: `http://localhost:${ctx.config.API_PORT}`
      });
      const project = await ctx.projects.saveDeploymentRecord(existingProject.id, deployment);

      ctx.publishEvent({
        projectId: project.id,
        agent: "deployment",
        level: deployment.status === "healthy" ? "success" : "error",
        message:
          deployment.status === "healthy"
            ? `Deployment healthy at ${deployment.url}.`
            : "Deployment completed with failing health checks."
      });

      response.json({ project, deployment });
    } catch (error) {
      if (error instanceof DeploymentError) {
        next(new ApiError(409, error.message));
        return;
      }

      next(error);
    }
  });

  app.post("/api/projects/:projectId/documents", async (request, response, next) => {
    try {
      const existingProject = await ctx.projects.findById(request.params.projectId);

      if (!existingProject) {
        throw new ApiError(404, "Project not found.");
      }

      ctx.publishEvent({
        projectId: existingProject.id,
        agent: "document",
        level: "info",
        message: "Document Agent prepared founder documents for Foxit generation."
      });

      const preparedArtifact = await ctx.document.prepare({
        projectId: existingProject.id,
        idea: existingProject.idea,
        ...(existingProject.marketResearch ? { marketResearch: existingProject.marketResearch } : {}),
        ...(existingProject.domainResearch ? { domainResearch: existingProject.domainResearch } : {}),
        ...(existingProject.websiteArtifact ? { websiteArtifact: existingProject.websiteArtifact } : {}),
        ...(existingProject.backendArtifact ? { backendArtifact: existingProject.backendArtifact } : {}),
        ...(existingProject.deploymentRecord ? { deploymentRecord: existingProject.deploymentRecord } : {})
      });

      if (!preparedArtifact.validation.passed) {
        throw new ApiError(409, "Prepared documents failed validation.");
      }

      const actionRequest = toolActionRequestSchema.parse({
        projectId: existingProject.id,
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
      await ctx.recordReceiptAudit(receipt, existingProject.id, `${preparedArtifact.productName} founder documents`);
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
      const project = await ctx.projects.saveDocumentArtifact(existingProject.id, generatedArtifact);

      ctx.publishEvent({
        projectId: project.id,
        agent: "document",
        level: "success",
        message: `Foxit generated ${generatedArtifact.documents.length} founder documents for ${generatedArtifact.productName}.`
      });

      response.json({ project, artifact: generatedArtifact, receipt });
    } catch (error) {
      if (error instanceof FoxitConfigurationError || (error instanceof Error && error.message.includes("FOXIT_"))) {
        next(new ApiError(424, error.message));
        return;
      }

      next(mapApprovalError(error));
    }
  });
}
