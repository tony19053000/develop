import { foxitESignStatusSchema } from "@launchforge/shared";
import { z } from "zod";
import { ApprovalRepositoryError } from "../approvals.js";
import { ApiError } from "../errors.js";

export const registerDomainPayloadSchema = z.object({
  domainName: z.string().min(1),
  years: z.number().int().min(1).max(10),
  price: z.number().nullable().optional()
});

export const updateESignStatusSchema = z.object({
  foxitEnvelopeId: z.string().min(1),
  status: foxitESignStatusSchema
});

export const refreshESignStatusSchema = z.object({
  foxitEnvelopeId: z.string().min(1).optional()
});

/** Normalizes the many spellings Foxit uses for envelope state into our own enum. */
export function mapFoxitESignStatus(status: string) {
  const normalized = status.toLowerCase().replace(/[\s-]+/g, "_");

  if (normalized === "draft" || normalized === "prepared") {
    return "human_action_required";
  }

  if (normalized === "shared" || normalized === "partially_signed") {
    return "shared";
  }

  if (normalized === "completed" || normalized === "folder_completed") {
    return "completed";
  }

  if (normalized === "executed" || normalized === "folder_executed") {
    return "executed";
  }

  return foxitESignStatusSchema.catch("shared").parse(normalized);
}

/**
 * Reads an approval token when one was supplied. A missing token is not an error here:
 * the route falls back to session-based authorization, and the repository rejects a
 * decision that has neither.
 */
export function optionalApprovalToken(body: unknown): string | undefined {
  if (typeof body === "object" && body !== null && "token" in body && typeof body.token === "string") {
    return body.token;
  }

  return undefined;
}

export function parseDecidedBy(body: unknown): string {
  if (typeof body === "object" && body !== null && "decidedBy" in body && typeof body.decidedBy === "string") {
    return body.decidedBy;
  }

  return "founder";
}

export function parseApprovalId(body: unknown): string {
  if (typeof body === "object" && body !== null && "approvalId" in body && typeof body.approvalId === "string") {
    return body.approvalId;
  }

  throw new ApiError(400, "Approval id is required.");
}

export function mapApprovalError(error: unknown): unknown {
  if (error instanceof ApprovalRepositoryError) {
    return new ApiError(error.statusCode, error.message);
  }

  if (error instanceof Error && error.message.includes("Approval token")) {
    return new ApiError(403, error.message);
  }

  return error;
}
