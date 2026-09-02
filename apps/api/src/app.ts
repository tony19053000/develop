import cors from "cors";
import express from "express";
import { attachUser, requireProjectOwner, requireUser } from "./auth.js";
import { createAppContext, type AppDependencies } from "./context.js";
import { errorHandler, notFound } from "./errors.js";
import { registerApprovalRoutes } from "./routes/approvals.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerArtifactRoutes } from "./routes/artifacts.js";
import { registerAuditRoutes } from "./routes/audit.js";
import { registerESignRoutes } from "./routes/esign.js";
import { registerProjectRoutes } from "./routes/projects.js";
import { registerResearchRoutes } from "./routes/research.js";
import { registerSecureExecutionRoutes } from "./routes/secureExecutions.js";

export type { AppDependencies } from "./context.js";

/**
 * Composition root. Every route group is registered from its own module against a shared
 * application context, so this file stays a map of the API rather than its implementation.
 */
export function createApp(dependencies: AppDependencies) {
  const ctx = createAppContext(dependencies);
  const app = express();

  app.use(cors({ origin: ctx.config.WEB_ORIGIN, credentials: true }));
  app.use(express.json({ limit: "1mb" }));
  app.use(attachUser(ctx.users));
  app.use("/deployments", express.static(ctx.deployments.publicRoot, { extensions: ["html"], index: "index.html" }));
  app.use("/documents", express.static(ctx.documentsRoot));

  app.get("/health", (_request, response) => {
    response.json({
      ok: true,
      service: "launchforge-api",
      environment: ctx.config.NODE_ENV
    });
  });

  registerAuthRoutes(app, ctx);

  // Everything below acts on a project or a privileged action, so it requires a signed-in
  // user; project-scoped routes additionally require that the user owns the project.
  app.use("/api/projects", requireUser);
  app.use("/api/projects/:projectId", requireProjectOwner((projectId) => ctx.projects.findOwnerId(projectId)));
  // The approval page is reachable from an email link, so the public detail read and the
  // token-authorized decision routes stay open. Authorization for a decision still comes
  // from the signed single-use token or an owner session - never from the id alone.
  app.use("/api/approvals", (request, response, next) => {
    if (/^\/[^/]+\/(public|approve|reject)$/.test(request.path)) {
      next();
      return;
    }

    requireUser(request, response, next);
  });
  app.use("/api/secure-executions", requireUser);
  app.use("/api/agentlatch", requireUser);
  app.use("/api/audit-events", requireUser);

  registerProjectRoutes(app, ctx);
  registerAuditRoutes(app, ctx);
  registerResearchRoutes(app, ctx);
  registerArtifactRoutes(app, ctx);
  registerESignRoutes(app, ctx);
  registerApprovalRoutes(app, ctx);
  registerSecureExecutionRoutes(app, ctx);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
