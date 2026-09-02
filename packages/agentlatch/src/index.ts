import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { agentRoleSchema } from "@launchforge/shared";

export const agentLatchDecisionSchema = z.enum([
  "AUTO_ALLOW",
  "APPROVAL_REQUIRED",
  "HIGH_RISK_APPROVAL",
  "HUMAN_ONLY",
  "DENY"
]);

export const toolActionTypeSchema = z.enum([
  "serpapi.search",
  "namecom.checkAvailability",
  "namecom.registerDomain",
  "namecom.updateDns",
  "xano.provisionBackend",
  "foxit.generateDocument",
  "foxit.createESignEnvelope",
  "foxit.getEnvelopeStatus",
  "foxit.sendForSignature",
  "system.read",
  "system.write"
]);

export const toolActionRequestSchema = z.object({
  id: z.string().default(() => randomUUID()),
  projectId: z.string(),
  requestedBy: agentRoleSchema,
  actionType: toolActionTypeSchema,
  resource: z.string(),
  payload: z.record(z.unknown()),
  reason: z.string().min(1),
  createdAt: z.string().datetime().default(() => new Date().toISOString())
});

export const agentLatchPolicyResultSchema = z.object({
  id: z.string().default(() => randomUUID()),
  requestId: z.string(),
  decision: agentLatchDecisionSchema,
  category: z.string(),
  explanation: z.string(),
  payloadHash: z.string(),
  requiresHumanApproval: z.boolean(),
  executable: z.boolean(),
  evaluatedAt: z.string().datetime().default(() => new Date().toISOString())
});

/**
 * `consumed` is terminal. An approval moves there when its privileged execution is
 * claimed, so a single human approval can authorize exactly one execution.
 */
export const approvalStatusSchema = z.enum(["pending", "approved", "rejected", "expired", "consumed"]);

export const approvalRequestSchema = z.object({
  id: z.string().default(() => randomUUID()),
  projectId: z.string(),
  actionRequest: toolActionRequestSchema,
  decision: agentLatchPolicyResultSchema,
  status: approvalStatusSchema.default("pending"),
  approvalUrl: z.string().url(),
  tokenExpiresAt: z.string().datetime(),
  decidedAt: z.string().datetime().optional(),
  decidedBy: z.string().optional(),
  rejectionReason: z.string().optional(),
  consumedAt: z.string().datetime().optional(),
  executionId: z.string().optional(),
  createdAt: z.string().datetime().default(() => new Date().toISOString()),
  updatedAt: z.string().datetime().default(() => new Date().toISOString())
});

export const approvalTokenPayloadSchema = z.object({
  approvalId: z.string(),
  requestId: z.string(),
  payloadHash: z.string(),
  expiresAt: z.string().datetime()
});

export type AgentLatchDecision = z.infer<typeof agentLatchDecisionSchema>;
export type AgentLatchPolicyResult = z.infer<typeof agentLatchPolicyResultSchema>;
export type ApprovalRequest = z.infer<typeof approvalRequestSchema>;
export type ApprovalStatus = z.infer<typeof approvalStatusSchema>;
export type ApprovalTokenPayload = z.infer<typeof approvalTokenPayloadSchema>;
export type ToolActionRequest = z.infer<typeof toolActionRequestSchema>;
export type ToolActionType = z.infer<typeof toolActionTypeSchema>;

export interface AgentLatchPolicyEngine {
  evaluate(request: ToolActionRequest): AgentLatchPolicyResult;
}

export class ProtectedToolExecutionError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export function createAgentLatchPolicyEngine(): AgentLatchPolicyEngine {
  return {
    evaluate(request) {
      const parsedRequest = toolActionRequestSchema.parse(request);
      return agentLatchPolicyResultSchema.parse({
        requestId: parsedRequest.id,
        ...classifyRequest(parsedRequest),
        payloadHash: hashPayload(parsedRequest.payload)
      });
    }
  };
}

export function createProtectedToolExecutor(engine: AgentLatchPolicyEngine) {
  return async function executeProtectedTool<T>(
    request: ToolActionRequest,
    operation: () => Promise<T>,
    approvedResult?: AgentLatchPolicyResult
  ): Promise<T> {
    const result = approvedResult ?? engine.evaluate(request);

    if (result.requestId !== request.id) {
      throw new ProtectedToolExecutionError("AgentLatch decision does not match the action request.");
    }

    if (result.payloadHash !== hashPayload(request.payload)) {
      throw new ProtectedToolExecutionError("AgentLatch decision payload hash does not match the action request.");
    }

    if (!result.executable) {
      throw new ProtectedToolExecutionError(`AgentLatch blocked execution: ${result.decision}.`);
    }

    return operation();
  };
}

export function hashPayload(payload: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(sortValue(payload))).digest("hex");
}

export function createApprovalToken(payload: ApprovalTokenPayload, secret: string): string {
  const encodedPayload = Buffer.from(JSON.stringify(approvalTokenPayloadSchema.parse(payload))).toString("base64url");
  const signature = signTokenPayload(encodedPayload, secret);
  return `${encodedPayload}.${signature}`;
}

export function verifyApprovalToken(token: string, secret: string, now = new Date()): ApprovalTokenPayload {
  const [encodedPayload, signature] = token.split(".");

  if (!encodedPayload || !signature) {
    throw new ProtectedToolExecutionError("Approval token is malformed.");
  }

  const expectedSignature = signTokenPayload(encodedPayload, secret);
  const provided = Buffer.from(signature);
  const expected = Buffer.from(expectedSignature);

  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    throw new ProtectedToolExecutionError("Approval token signature is invalid.");
  }

  const payload = approvalTokenPayloadSchema.parse(JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")));

  if (Date.parse(payload.expiresAt) <= now.getTime()) {
    throw new ProtectedToolExecutionError("Approval token has expired.");
  }

  return payload;
}

export function createExecutableApprovalDecision(decision: AgentLatchPolicyResult): AgentLatchPolicyResult {
  if (decision.decision !== "APPROVAL_REQUIRED" && decision.decision !== "HIGH_RISK_APPROVAL") {
    throw new ProtectedToolExecutionError(`AgentLatch decision ${decision.decision} cannot be converted by approval.`);
  }

  return agentLatchPolicyResultSchema.parse({
    ...decision,
    executable: true,
    requiresHumanApproval: false
  });
}

type Classification = Omit<AgentLatchPolicyResult, "id" | "requestId" | "payloadHash" | "evaluatedAt">;

const humanOnly = (explanation: string, category: string): Classification => ({
  decision: "HUMAN_ONLY",
  category,
  explanation,
  requiresHumanApproval: true,
  executable: false
});

const highRiskApproval = (explanation: string, category: string): Classification => ({
  decision: "HIGH_RISK_APPROVAL",
  category,
  explanation,
  requiresHumanApproval: true,
  executable: false
});

const approvalRequired = (explanation: string, category: string): Classification => ({
  decision: "APPROVAL_REQUIRED",
  category,
  explanation,
  requiresHumanApproval: true,
  executable: false
});

const autoAllow = (explanation: string, category: string): Classification => ({
  decision: "AUTO_ALLOW",
  category,
  explanation,
  requiresHumanApproval: false,
  executable: true
});

const deny = (explanation: string, category: string): Classification => ({
  decision: "DENY",
  category,
  explanation,
  requiresHumanApproval: false,
  executable: false
});

/**
 * Every action type is classified explicitly and the switch is exhaustive.
 *
 * A new member of `toolActionTypeSchema` fails to compile until it is given a branch here,
 * and any action that somehow reaches the tail is denied. The policy fails closed: a
 * forgotten classification can never be silently auto-allowed.
 */
function classifyRequest(request: ToolActionRequest): Classification {
  switch (request.actionType) {
    case "foxit.sendForSignature":
      return humanOnly(
        "Agents cannot sign or initiate signature execution as the user.",
        "human-only-signature"
      );

    case "namecom.registerDomain":
      return highRiskApproval(
        "Domain registration is a paid ownership action and requires high-risk approval.",
        "paid-domain-registration"
      );

    case "namecom.updateDns":
    case "xano.provisionBackend":
      return approvalRequired(
        "Infrastructure-changing sponsor actions require explicit approval.",
        "external-infrastructure-change"
      );

    case "system.write":
      return deny("Direct system writes are outside the sponsor action boundary.", "local-system-write");

    case "serpapi.search":
    case "namecom.checkAvailability":
    case "system.read":
      return autoAllow("Read-only research may execute without approval.", "read-only-research");

    case "foxit.generateDocument":
    case "foxit.createESignEnvelope":
    case "foxit.getEnvelopeStatus":
      return autoAllow(
        "Preparing and reading documents is permitted; sending and signing remain human-only.",
        "document-preparation"
      );

    default:
      return denyUnclassified(request.actionType);
  }
}

function denyUnclassified(actionType: never): Classification {
  return deny(
    `Action type ${String(actionType)} has no AgentLatch classification and is denied by default.`,
    "unclassified-action"
  );
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortValue);
  }

  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nestedValue]) => [key, sortValue(nestedValue)])
    );
  }

  return value;
}

function signTokenPayload(encodedPayload: string, secret: string): string {
  return createHmac("sha256", secret).update(encodedPayload).digest("base64url");
}
