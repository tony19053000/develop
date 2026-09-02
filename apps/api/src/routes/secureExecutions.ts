import type { Express } from "express";
import { createDnsRecordInputSchema, HttpNameComClient, XanoConfigurationError } from "@launchforge/integrations";
import { backendArtifactSchema } from "@launchforge/shared";
import type { AppContext } from "../context.js";
import { ApiError } from "../errors.js";
import { mapApprovalError, parseApprovalId, registerDomainPayloadSchema } from "./helpers.js";

export function registerSecureExecutionRoutes(app: Express, ctx: AppContext): void {
  app.post("/api/secure-executions/dry-run", async (request, response, next) => {
    try {
      const approvalId = parseApprovalId(request.body);
      const approval = await ctx.approvals.findById(approvalId);

      if (!approval) {
        throw new ApiError(404, "Approval not found.");
      }

      const receipt = await ctx.secureExecutor.execute({
        request: approval.actionRequest,
        approval: approval.decision,
        operation: async () => ({
          dryRun: true,
          protectedAction: approval.actionRequest.actionType,
          resource: approval.actionRequest.resource
        })
      });
      await ctx.recordReceiptAudit(receipt, approval.projectId, approval.actionRequest.resource);

      ctx.publishEvent({
        projectId: approval.projectId,
        agent: "agentlatch",
        level: "success",
        message: `SecureExecutor dry-run completed for ${approval.actionRequest.actionType}.`
      });

      response.json({ receipt });
    } catch (error) {
      next(mapApprovalError(error));
    }
  });

  app.post("/api/secure-executions/namecom/register-domain", async (request, response, next) => {
    try {
      const approvalId = parseApprovalId(request.body);
      // Claims the approval atomically. A replayed request finds it already consumed.
      const approval = await ctx.approvals.consume(approvalId, "namecom.registerDomain");
      const payload = registerDomainPayloadSchema.parse(approval.actionRequest.payload);
      const receipt = await ctx.secureExecutor.execute({
        request: approval.actionRequest,
        approval: approval.decision,
        operation: async (context) => {
          const nameCom = new HttpNameComClient({
            username: await context.getSecret("NAMECOM_USERNAME"),
            apiToken: await context.getSecret("NAMECOM_API_TOKEN"),
            baseUrl: ctx.config.NAMECOM_API_BASE_URL
          });
          const [availability] = await nameCom.checkAvailability({ domainNames: [payload.domainName] });

          if (!availability?.purchasable) {
            throw new ApiError(409, `Domain is no longer purchasable: ${payload.domainName}.`);
          }

          if (availability.premium || availability.purchaseType !== "registration") {
            throw new ApiError(409, "Phase 8 only permits standard non-premium registrations.");
          }

          const registeredDomain = await nameCom.registerDomain({
            domainName: payload.domainName,
            years: payload.years,
            idempotencyKey: approval.id
          });

          return {
            registered: true,
            domainName: registeredDomain.domainName,
            expireDate: registeredDomain.expireDate,
            autorenewEnabled: registeredDomain.autorenewEnabled,
            locked: registeredDomain.locked,
            privacyEnabled: registeredDomain.privacyEnabled,
            order: registeredDomain.order,
            totalPaid: registeredDomain.totalPaid
          };
        }
      });
      await ctx.recordReceiptAudit(receipt, approval.projectId, payload.domainName);

      ctx.publishEvent({
        projectId: approval.projectId,
        agent: "agentlatch",
        level: "success",
        message: `SecureExecutor registered ${payload.domainName} through name.com.`
      });

      response.json({ receipt });
    } catch (error) {
      next(mapApprovalError(error));
    }
  });

  app.post("/api/secure-executions/namecom/update-dns", async (request, response, next) => {
    try {
      const approvalId = parseApprovalId(request.body);
      // Claims the approval atomically, so one approval writes one DNS record.
      const approval = await ctx.approvals.consume(approvalId, "namecom.updateDns");
      const payload = createDnsRecordInputSchema.parse(approval.actionRequest.payload);
      const receipt = await ctx.secureExecutor.execute({
        request: approval.actionRequest,
        approval: approval.decision,
        operation: async (context) => {
          const nameCom = new HttpNameComClient({
            username: await context.getSecret("NAMECOM_USERNAME"),
            apiToken: await context.getSecret("NAMECOM_API_TOKEN"),
            baseUrl: ctx.config.NAMECOM_API_BASE_URL
          });
          const record = await nameCom.createDnsRecord(payload);

          return {
            dnsRecordCreated: true,
            recordId: record.id,
            domainName: record.domainName,
            fqdn: record.fqdn,
            type: record.type,
            answer: record.answer,
            ttl: record.ttl
          };
        }
      });
      await ctx.recordReceiptAudit(receipt, approval.projectId, payload.domainName);

      ctx.publishEvent({
        projectId: approval.projectId,
        agent: "domain",
        level: "success",
        message: `SecureExecutor created a ${payload.type} record for ${payload.domainName}.`
      });

      response.json({ receipt });
    } catch (error) {
      next(mapApprovalError(error));
    }
  });

  app.post("/api/secure-executions/xano/provision-backend", async (request, response, next) => {
    try {
      const approvalId = parseApprovalId(request.body);
      // Claims the approval atomically, so one approval cannot provision Xano twice.
      const approval = await ctx.approvals.consume(approvalId, "xano.provisionBackend");
      const plannedArtifact = backendArtifactSchema.parse(approval.actionRequest.payload);
      const receipt = await ctx.secureExecutor.execute({
        request: approval.actionRequest,
        approval: approval.decision,
        operation: async (context) => {
          const xano = ctx.createXanoClient(await context.getSecret("XANO_API_KEY"));
          const provisioning = await xano.provisionBackend({
            productName: plannedArtifact.productName,
            apiGroupName: `${plannedArtifact.productName} API`,
            tables: plannedArtifact.tables,
            endpoints: plannedArtifact.endpoints
          });
          const provisionedArtifact = backendArtifactSchema.parse({
            ...plannedArtifact,
            mode: "provisioned",
            provisioning,
            updatedAt: new Date().toISOString()
          });

          await ctx.projects.saveBackendArtifact(approval.projectId, provisionedArtifact);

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
      await ctx.recordReceiptAudit(receipt, approval.projectId, `${plannedArtifact.productName} API`);

      ctx.publishEvent({
        projectId: approval.projectId,
        agent: "backend",
        level: "success",
        message: `SecureExecutor provisioned Xano backend for ${plannedArtifact.productName}.`
      });

      response.json({ receipt });
    } catch (error) {
      if (error instanceof XanoConfigurationError) {
        next(new ApiError(424, error.message));
        return;
      }

      next(mapApprovalError(error));
    }
  });
}
