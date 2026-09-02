import type { Express } from "express";
import { auditEventTypeSchema } from "@launchforge/shared";
import type { AppContext } from "../context.js";

export function registerAuditRoutes(app: Express, ctx: AppContext): void {
  app.get("/api/audit-events", async (request, response, next) => {
    try {
      const projectId = typeof request.query.projectId === "string" ? request.query.projectId : undefined;
      const type = typeof request.query.type === "string" ? auditEventTypeSchema.parse(request.query.type) : undefined;
      const limit =
        typeof request.query.limit === "string" && request.query.limit.trim()
          ? Number.parseInt(request.query.limit, 10)
          : undefined;

      response.json({
        auditEvents: await ctx.audits.list({
          ...(projectId ? { projectId } : {}),
          ...(type ? { type } : {}),
          ...(limit ? { limit } : {})
        })
      });
    } catch (error) {
      next(error);
    }
  });
}
