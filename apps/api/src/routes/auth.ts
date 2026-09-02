import type { Express } from "express";
import { buildClearedSessionCookie, buildSessionCookie, requireUser } from "../auth.js";
import type { AppContext } from "../context.js";
import { ApiError } from "../errors.js";
import { credentialsSchema, signUpSchema, UserRepositoryError } from "../users.js";

export function registerAuthRoutes(app: Express, ctx: AppContext): void {
  const secureCookies = ctx.config.NODE_ENV === "production";

  app.post("/api/auth/sign-up", async (request, response, next) => {
    try {
      const input = signUpSchema.parse(request.body);
      const user = await ctx.users.createUser(input);
      const { session } = await ctx.users.createSession(user.id);

      await ctx.audits.record({
        type: "agent_event",
        severity: "success",
        actor: user.email,
        action: "auth.sign_up",
        metadata: { userId: user.id }
      });

      response.setHeader("Set-Cookie", buildSessionCookie(session.id, session.expiresAt, secureCookies));
      response.status(201).json({ user });
    } catch (error) {
      next(error instanceof UserRepositoryError ? new ApiError(error.statusCode, error.message) : error);
    }
  });

  app.post("/api/auth/sign-in", async (request, response, next) => {
    try {
      const input = credentialsSchema.parse(request.body);
      const user = await ctx.users.verifyCredentials(input);

      if (!user) {
        // One message for both a missing account and a wrong password, so the response
        // does not confirm which emails are registered.
        throw new ApiError(401, "Email or password is incorrect.");
      }

      const { session } = await ctx.users.createSession(user.id);

      await ctx.audits.record({
        type: "agent_event",
        severity: "success",
        actor: user.email,
        action: "auth.sign_in",
        metadata: { userId: user.id }
      });

      response.setHeader("Set-Cookie", buildSessionCookie(session.id, session.expiresAt, secureCookies));
      response.json({ user });
    } catch (error) {
      next(error instanceof UserRepositoryError ? new ApiError(error.statusCode, error.message) : error);
    }
  });

  app.post("/api/auth/sign-out", async (request, response, next) => {
    try {
      if (request.sessionId) {
        await ctx.users.deleteSession(request.sessionId);
      }

      response.setHeader("Set-Cookie", buildClearedSessionCookie(secureCookies));
      response.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/auth/session", (request, response) => {
    response.json({ user: request.user ?? null });
  });

  app.get("/api/auth/me", requireUser, (request, response) => {
    response.json({ user: request.user });
  });
}
