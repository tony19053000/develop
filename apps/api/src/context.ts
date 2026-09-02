import path from "node:path";
import type {
  AgentLatchPolicyEngine,
  AgentLatchPolicyResult,
  ApprovalRequest,
  ToolActionRequest
} from "@launchforge/agentlatch";
import type {
  BackendAgent,
  DocumentAgent,
  DomainAgent,
  MarketBrandAgent,
  OrchestratorRuntime,
  WebsiteProductAgent
} from "@launchforge/agents";
import type { FoxitClient, FoxitESignClient, XanoClient } from "@launchforge/integrations";
import type { SecureExecutionReceipt, SecureExecutor } from "@launchforge/secure-executor";
import type { ApiConfig } from "./config.js";
import type { ApprovalRepository } from "./approvals.js";
import type { AuditRepository } from "./audit.js";
import type { DeploymentService } from "./deployments.js";
import type { EventBus } from "./events.js";
import type { ProjectRepository } from "./storage.js";
import type { UserRepository } from "./users.js";
import type { NotificationService } from "./notifications.js";

/**
 * Everything the API is constructed from. Every dependency is injected so tests can
 * substitute fakes without touching module state.
 */
export interface AppDependencies {
  config: ApiConfig;
  projects: ProjectRepository;
  events: EventBus;
  audits: AuditRepository;
  users: UserRepository;
  notifications: NotificationService;
  orchestrator: OrchestratorRuntime;
  marketBrand: MarketBrandAgent;
  domain: DomainAgent;
  websiteProduct: WebsiteProductAgent;
  backend: BackendAgent;
  document: DocumentAgent;
  createXanoClient: (apiKey: string) => XanoClient;
  createFoxitClient: (credentials: { apiKey?: string; clientSecret?: string }) => FoxitClient;
  createFoxitESignClient: (clientSecret: string) => FoxitESignClient;
  agentLatch: AgentLatchPolicyEngine;
  approvals: ApprovalRepository;
  secureExecutor: SecureExecutor;
  deployments: DeploymentService;
}

/**
 * The dependencies plus the audit and event helpers every route group shares.
 */
export interface AppContext extends AppDependencies {
  documentsRoot: string;
  publishEvent: (input: Parameters<EventBus["publish"]>[0]) => ReturnType<EventBus["publish"]>;
  recordPolicyDecision: (request: ToolActionRequest, decision: AgentLatchPolicyResult) => Promise<unknown>;
  recordApprovalAudit: (approval: ApprovalRequest, action: string) => Promise<unknown>;
  recordReceiptAudit: (receipt: SecureExecutionReceipt, projectId: string, resource?: string) => Promise<unknown>;
}

export function createAppContext(dependencies: AppDependencies): AppContext {
  const { config, events, audits } = dependencies;
  const documentsRoot = path.join(config.DATA_DIR, "documents");

  const publishEvent: AppContext["publishEvent"] = (input) => {
    const event = events.publish(input);

    if (config.NODE_ENV !== "test") {
      void audits
        .record({
          projectId: input.projectId,
          type: "agent_event",
          severity: input.level,
          actor: input.agent,
          action: input.message,
          metadata: { eventId: event.id, level: event.level }
        })
        .catch(() => undefined);
    }

    return event;
  };

  const recordPolicyDecision: AppContext["recordPolicyDecision"] = (request, decision) =>
    audits.record({
      projectId: request.projectId,
      type: "policy_decision",
      severity: decision.executable ? "success" : decision.decision === "DENY" ? "error" : "warning",
      actor: request.requestedBy,
      action: request.actionType,
      resource: request.resource,
      decision: decision.decision,
      metadata: {
        requestId: request.id,
        payloadHash: decision.payloadHash,
        category: decision.category,
        requiresHumanApproval: decision.requiresHumanApproval,
        executable: decision.executable
      }
    });

  const recordApprovalAudit: AppContext["recordApprovalAudit"] = (approval, action) =>
    audits.record({
      projectId: approval.projectId,
      type: action === "created" ? "approval_created" : "approval_decided",
      severity: approval.status === "rejected" ? "error" : approval.status === "approved" ? "success" : "warning",
      actor: approval.decidedBy ?? approval.actionRequest.requestedBy,
      action,
      resource: approval.actionRequest.resource,
      decision: approval.status,
      metadata: {
        approvalId: approval.id,
        actionType: approval.actionRequest.actionType,
        requestId: approval.actionRequest.id,
        payloadHash: approval.decision.payloadHash,
        tokenExpiresAt: approval.tokenExpiresAt
      }
    });

  const recordReceiptAudit: AppContext["recordReceiptAudit"] = (receipt, projectId, resource) =>
    audits.record({
      projectId,
      type: "secure_execution",
      severity: "success",
      actor: "secure-executor",
      action: receipt.actionType,
      ...(resource ? { resource } : {}),
      evidenceVerified: receipt.evidenceVerified,
      metadata: {
        receiptId: receipt.id,
        requestId: receipt.requestId,
        payloadHash: receipt.payloadHash,
        mode: receipt.mode,
        teeProvider: receipt.teeProvider,
        result: receipt.result
      }
    });

  return {
    ...dependencies,
    documentsRoot,
    publishEvent,
    recordPolicyDecision,
    recordApprovalAudit,
    recordReceiptAudit
  };
}
