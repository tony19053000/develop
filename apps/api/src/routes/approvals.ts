import type { Express } from "express";
import { toolActionRequestSchema } from "@launchforge/agentlatch";
import type { AppContext } from "../context.js";
import { ApiError } from "../errors.js";
import { mapApprovalError, optionalApprovalToken, parseDecidedBy } from "./helpers.js";

export function registerApprovalRoutes(app: Express, ctx: AppContext): void {
  app.post("/api/agentlatch/evaluate", async (request, response, next) => {
    try {
      const actionRequest = toolActionRequestSchema.parse(request.body);
      const decision = ctx.agentLatch.evaluate(actionRequest);
      await ctx.recordPolicyDecision(actionRequest, decision);

      ctx.publishEvent({
        projectId: actionRequest.projectId,
        agent: "agentlatch",
        level: decision.executable ? "success" : "warning",
        message: `AgentLatch classified ${actionRequest.actionType} as ${decision.decision}.`
      });

      response.json({ decision });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/approvals", async (_request, response, next) => {
    try {
      response.json({ approvals: await ctx.approvals.list() });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/approvals", async (request, response, next) => {
    try {
      const actionRequest = toolActionRequestSchema.parse(request.body);
      const decision = ctx.agentLatch.evaluate(actionRequest);
      await ctx.recordPolicyDecision(actionRequest, decision);

      if (!decision.requiresHumanApproval || decision.decision === "HUMAN_ONLY") {
        throw new ApiError(409, `AgentLatch decision ${decision.decision} cannot create a normal approval request.`);
      }

      const { approval, token } = await ctx.approvals.create({
        actionRequest,
        decision,
        webOrigin: ctx.config.WEB_ORIGIN,
        tokenSecret: ctx.config.APPROVAL_TOKEN_SECRET
      });
      const project = await ctx.projects.markApprovalPending(actionRequest.projectId);
      await ctx.recordApprovalAudit(approval, "created");

      ctx.publishEvent({
        projectId: actionRequest.projectId,
        agent: "agentlatch",
        level: "warning",
        message: `Approval required for ${actionRequest.actionType}. Workflow paused.`
      });

      response.status(201).json({ approval, token, project });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/approvals/:approvalId/public", async (request, response, next) => {
    try {
      const approval = await ctx.approvals.findById(request.params.approvalId);

      if (!approval) {
        throw new ApiError(404, "Approval not found.");
      }

      // Deliberately narrow: enough for the approver to understand what they are deciding,
      // without exposing the action payload to anyone holding only the approval id.
      response.json({
        approval: {
          id: approval.id,
          projectId: approval.projectId,
          status: approval.status,
          actionType: approval.actionRequest.actionType,
          resource: approval.actionRequest.resource,
          requestedBy: approval.actionRequest.requestedBy,
          reason: approval.actionRequest.reason,
          decision: approval.decision.decision,
          category: approval.decision.category,
          explanation: approval.decision.explanation,
          tokenExpiresAt: approval.tokenExpiresAt,
          createdAt: approval.createdAt,
          decidedAt: approval.decidedAt,
          decidedBy: approval.decidedBy
        }
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/approvals/:approvalId/approve", async (request, response, next) => {
    try {
      const approval = await ctx.approvals.approve({
        id: request.params.approvalId,
        token: optionalApprovalToken(request.body),
        tokenSecret: ctx.config.APPROVAL_TOKEN_SECRET,
        decidedBy: request.user?.email ?? parseDecidedBy(request.body),
        sessionAuthorized: await ownsApproval(ctx, request.params.approvalId, request.user?.id)
      });
      const project = await ctx.projects.markApprovalResolved(approval.projectId, true);
      await ctx.recordApprovalAudit(approval, "approved");

      ctx.publishEvent({
        projectId: approval.projectId,
        agent: "agentlatch",
        level: "success",
        message: `Approval granted for ${approval.actionRequest.actionType}. Workflow can resume.`
      });

      response.json({ approval, project });
    } catch (error) {
      next(mapApprovalError(error));
    }
  });

  app.post("/api/approvals/:approvalId/reject", async (request, response, next) => {
    try {
      const approval = await ctx.approvals.reject({
        id: request.params.approvalId,
        token: optionalApprovalToken(request.body),
        tokenSecret: ctx.config.APPROVAL_TOKEN_SECRET,
        decidedBy: request.user?.email ?? parseDecidedBy(request.body),
        sessionAuthorized: await ownsApproval(ctx, request.params.approvalId, request.user?.id),
        ...(typeof request.body?.reason === "string" ? { rejectionReason: request.body.reason } : {})
      });
      const project = await ctx.projects.markApprovalResolved(approval.projectId, false);
      await ctx.recordApprovalAudit(approval, "rejected");

      ctx.publishEvent({
        projectId: approval.projectId,
        agent: "agentlatch",
        level: "error",
        message: `Approval rejected for ${approval.actionRequest.actionType}. Workflow stopped.`
      });

      response.json({ approval, project });
    } catch (error) {
      next(mapApprovalError(error));
    }
  });
}

/**
 * True when the signed-in user owns the project this approval belongs to, which is what
 * lets the dashboard record a decision without an emailed token.
 */
async function ownsApproval(ctx: AppContext, approvalId: string, userId?: string): Promise<boolean> {
  if (!userId) {
    return false;
  }

  const approval = await ctx.approvals.findById(approvalId);

  if (!approval) {
    return false;
  }

  const ownerId = await ctx.projects.findOwnerId(approval.projectId);

  // Projects created before accounts existed have no owner; any signed-in user may act on
  // them, matching the ownership rule enforced by requireProjectOwner.
  return ownerId === undefined || ownerId === userId;
}
