import type { NextFunction, Request, Response } from "express";
import { ApiError } from "./errors.js";
import type { User, UserRepository } from "./users.js";

export const SESSION_COOKIE = "launchforge_session";

declare module "express-serve-static-core" {
  interface Request {
    user?: User;
    sessionId?: string;
  }
}

/**
 * Resolves the session cookie into `request.user` when one is present and valid.
 *
 * This never rejects a request on its own. Enforcement is the job of `requireUser` and
 * `requireProjectOwner`, so read-only and public endpoints stay usable while every
 * consequential route opts in explicitly.
 */
export function attachUser(users: UserRepository) {
  return async function attachUserMiddleware(request: Request, _response: Response, next: NextFunction) {
    try {
      const sessionId = readSessionCookie(request);

      if (sessionId) {
        const found = await users.findSession(sessionId);

        if (found) {
          request.user = found.user;
          request.sessionId = found.session.id;
        }
      }

      next();
    } catch (error) {
      next(error);
    }
  };
}

/** Requires an authenticated user. */
export function requireUser(request: Request, _response: Response, next: NextFunction): void {
  if (!request.user) {
    next(new ApiError(401, "Authentication is required."));
    return;
  }

  next();
}

/**
 * Requires that the authenticated user owns the project named in the route.
 *
 * Legacy projects created before accounts existed carry no owner. They stay reachable by
 * any authenticated user so an existing install is not locked out of its own data; every
 * project created from now on is owned and enforced.
 */
export function requireProjectOwner(lookupOwnerId: (projectId: string) => Promise<string | undefined>) {
  return async function requireProjectOwnerMiddleware(request: Request, _response: Response, next: NextFunction) {
    try {
      if (!request.user) {
        throw new ApiError(401, "Authentication is required.");
      }

      const projectId = typeof request.params.projectId === "string" ? request.params.projectId : undefined;

      if (!projectId) {
        throw new ApiError(400, "Project id is required.");
      }

      const ownerId = await lookupOwnerId(projectId);

      if (ownerId && ownerId !== request.user.id) {
        throw new ApiError(403, "This project belongs to another account.");
      }

      next();
    } catch (error) {
      next(error);
    }
  };
}

export function readSessionCookie(request: Request): string | undefined {
  const header = request.headers.cookie;

  if (!header) {
    return undefined;
  }

  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=");

    if (name === SESSION_COOKIE) {
      return decodeURIComponent(rest.join("="));
    }
  }

  return undefined;
}

export function buildSessionCookie(sessionId: string, expiresAt: string, secure: boolean): string {
  const attributes = [
    `${SESSION_COOKIE}=${encodeURIComponent(sessionId)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Expires=${new Date(expiresAt).toUTCString()}`
  ];

  if (secure) {
    attributes.push("Secure");
  }

  return attributes.join("; ");
}

export function buildClearedSessionCookie(secure: boolean): string {
  const attributes = [`${SESSION_COOKIE}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];

  if (secure) {
    attributes.push("Secure");
  }

  return attributes.join("; ");
}
