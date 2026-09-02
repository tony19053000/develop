import type { Express } from "express";
import { createLaunchProjectSchema } from "@launchforge/shared";
import {
  FoxitConfigurationError,
  NameComConfigurationError,
  SerpApiConfigurationError,
  XanoConfigurationError
} from "@launchforge/integrations";
import type { AppContext } from "../context.js";
import { ApiError } from "../errors.js";
import { runFullLaunch } from "../services/orchestration.js";
import { mapApprovalError } from "./helpers.js";

export function registerProjectRoutes(app: Express, ctx: AppContext): void {
  app.get("/api/projects", async (request, response, next) => {
    try {
      response.json({ projects: await ctx.projects.list(request.user?.id) });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/projects", async (request, response, next) => {
    try {
      const input = createLaunchProjectSchema.parse(request.body);
      const createdProject = await ctx.projects.create(input, request.user?.id);
      ctx.publishEvent({
        projectId: createdProject.id,
        agent: "orchestrator",
        level: "info",
        message: "Launch project created. Orchestrator is creating the initial workflow."
      });

      const plan = await ctx.orchestrator.planLaunch({
        projectId: createdProject.id,
        idea: createdProject.idea
      });
      const project = await ctx.projects.applyWorkflowPlan(createdProject.id, plan);

      ctx.publishEvent({
        projectId: project.id,
        agent: "orchestrator",
        level: "success",
        message: "Initial launch workflow created with LangGraph orchestration."
      });
      response.status(201).json({ project });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/projects/:projectId", async (request, response, next) => {
    try {
      const project = await ctx.projects.findById(request.params.projectId);

      if (!project) {
        throw new ApiError(404, "Project not found.");
      }

      response.json({ project });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/projects/:projectId/orchestrate", async (request, response, next) => {
    try {
      const existingProject = await ctx.projects.findById(request.params.projectId);

      if (!existingProject) {
        throw new ApiError(404, "Project not found.");
      }

      ctx.publishEvent({
        projectId: existingProject.id,
        agent: "orchestrator",
        level: "info",
        message: "Orchestrator refresh requested."
      });

      const plan = await ctx.orchestrator.planLaunch({
        projectId: existingProject.id,
        idea: existingProject.idea
      });
      const project = await ctx.projects.applyWorkflowPlan(existingProject.id, plan);

      ctx.publishEvent({
        projectId: project.id,
        agent: "orchestrator",
        level: "success",
        message: "Launch workflow refreshed."
      });

      response.json({ project, plan });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/projects/:projectId/orchestrate/full", async (request, response, next) => {
    try {
      const result = await runFullLaunch(ctx, request.params.projectId);

      response.status(result.httpStatus).json({
        project: result.project,
        status: result.status,
        steps: result.steps,
        approvals: result.approvals,
        receipts: result.receipts,
        tokens: result.tokens
      });
    } catch (error) {
      if (
        error instanceof SerpApiConfigurationError ||
        error instanceof NameComConfigurationError ||
        error instanceof XanoConfigurationError ||
        error instanceof FoxitConfigurationError ||
        (error instanceof Error && error.message.includes("FOXIT_"))
      ) {
        next(new ApiError(424, error.message));
        return;
      }

      next(mapApprovalError(error));
    }
  });

  app.get("/api/projects/:projectId/events", async (request, response, next) => {
    try {
      const project = await ctx.projects.findById(request.params.projectId);

      if (!project) {
        throw new ApiError(404, "Project not found.");
      }

      response.setHeader("Content-Type", "text/event-stream");
      response.setHeader("Cache-Control", "no-cache");
      response.setHeader("Connection", "keep-alive");
      response.flushHeaders();

      for (const event of ctx.events.list(project.id)) {
        response.write(`event: agent-event\ndata: ${JSON.stringify(event)}\n\n`);
      }

      const unsubscribe = ctx.events.subscribe(project.id, (event) => {
        response.write(`event: agent-event\ndata: ${JSON.stringify(event)}\n\n`);
      });

      const heartbeat = setInterval(() => {
        response.write(": heartbeat\n\n");
      }, 30000);

      request.on("close", () => {
        clearInterval(heartbeat);
        unsubscribe();
        response.end();
      });
    } catch (error) {
      next(error);
    }
  });

}
