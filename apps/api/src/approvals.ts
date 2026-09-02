import { randomUUID } from "node:crypto";
import {
  approvalRequestSchema,
  createApprovalToken,
  createExecutableApprovalDecision,
  verifyApprovalToken,
  type AgentLatchPolicyResult,
  type ApprovalRequest,
  type ToolActionType,
  type ToolActionRequest
} from "@launchforge/agentlatch";
import type { LaunchForgeDatabase } from "./db.js";

export interface CreateApprovalInput {
  actionRequest: ToolActionRequest;
  decision: AgentLatchPolicyResult;
  webOrigin: string;
  tokenSecret: string;
  ttlMinutes?: number;
}

export interface ApprovalDecisionInput {
  id: string;
  tokenSecret: string;
  decidedBy: string;
  token?: string | undefined;
  sessionAuthorized?: boolean | undefined;
}

export interface ApprovalRepository {
  list(projectId?: string): Promise<ApprovalRequest[]>;
  findById(id: string): Promise<ApprovalRequest | undefined>;
  create(input: CreateApprovalInput): Promise<{ approval: ApprovalRequest; token: string }>;
  /**
   * Records a human decision.
   *
   * Authorization comes from one of two places: a signed single-use token (the email
   * approval link), or `sessionAuthorized` when the request already carries an
   * authenticated session belonging to the project's owner. One of the two is always
   * required - a decision can never be recorded on the strength of the approval id alone.
   */
  approve(input: ApprovalDecisionInput): Promise<ApprovalRequest>;
  reject(input: ApprovalDecisionInput & { rejectionReason?: string }): Promise<ApprovalRequest>;
  /**
   * Atomically claims an approved approval for exactly one privileged execution.
   *
   * The approval is moved to the terminal `consumed` state before the sponsor call runs,
   * so a replayed request finds it already spent and is rejected. Consumption is not
   * rolled back when the execution fails: once a paid or infrastructure-changing call has
   * been attempted the outcome is unknown, so the safe behaviour is to require a fresh
   * human approval rather than to allow a silent retry.
   */
  consume(id: string, expectedActionType: ToolActionType): Promise<ApprovalRequest>;
}

export class ApprovalRepositoryError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string
  ) {
    super(message);
  }
}

/**
 * Approvals are the security-critical store: single-use is enforced by claiming the row
 * inside a transaction, so two concurrent callers cannot both observe `approved` and both
 * proceed.
 */
export class SqliteApprovalRepository implements ApprovalRepository {
  constructor(private readonly db: LaunchForgeDatabase) {}

  async list(projectId?: string): Promise<ApprovalRequest[]> {
    const rows = projectId
      ? this.db
          .prepare("SELECT data FROM approvals WHERE project_id = ? ORDER BY created_at DESC")
          .all(projectId)
      : this.db.prepare("SELECT data FROM approvals ORDER BY created_at DESC").all();

    return (rows as { data: string }[]).map((row) => approvalRequestSchema.parse(JSON.parse(row.data)));
  }

  async findById(id: string): Promise<ApprovalRequest | undefined> {
    return this.readById(id);
  }

  async create(input: CreateApprovalInput): Promise<{ approval: ApprovalRequest; token: string }> {
    if (!input.decision.requiresHumanApproval || input.decision.decision === "HUMAN_ONLY") {
      throw new ApprovalRepositoryError(
        409,
        `Decision ${input.decision.decision} cannot create a normal approval request.`
      );
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + (input.ttlMinutes ?? 60) * 60_000).toISOString();
    const approvalId = randomUUID();
    const token = createApprovalToken(
      {
        approvalId,
        requestId: input.actionRequest.id,
        payloadHash: input.decision.payloadHash,
        expiresAt
      },
      input.tokenSecret
    );
    const approval = approvalRequestSchema.parse({
      id: approvalId,
      projectId: input.actionRequest.projectId,
      actionRequest: input.actionRequest,
      decision: input.decision,
      status: "pending",
      approvalUrl: `${input.webOrigin}/approvals/${approvalId}`,
      tokenExpiresAt: expiresAt,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString()
    });

    this.db
      .prepare(
        "INSERT INTO approvals (id, project_id, action_type, status, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        approval.id,
        approval.projectId,
        approval.actionRequest.actionType,
        approval.status,
        approval.createdAt,
        approval.updatedAt,
        JSON.stringify(approval)
      );

    return { approval, token };
  }

  async approve(input: ApprovalDecisionInput): Promise<ApprovalRequest> {
    return this.decide(input, "approved");
  }

  async reject(input: ApprovalDecisionInput & { rejectionReason?: string }): Promise<ApprovalRequest> {
    return this.decide(input, "rejected", input.rejectionReason);
  }

  async consume(id: string, expectedActionType: ToolActionType): Promise<ApprovalRequest> {
    const claim = this.db.transaction((approvalId: string) => {
      const approval = this.readById(approvalId);

      if (!approval) {
        throw new ApprovalRepositoryError(404, `Approval not found: ${approvalId}`);
      }

      if (approval.actionRequest.actionType !== expectedActionType) {
        throw new ApprovalRepositoryError(
          409,
          `Approval is for ${approval.actionRequest.actionType}, not ${expectedActionType}.`
        );
      }

      if (approval.status === "consumed") {
        throw new ApprovalRepositoryError(
          409,
          "Approval has already authorized an execution and cannot be reused."
        );
      }

      if (approval.status !== "approved") {
        throw new ApprovalRepositoryError(
          409,
          `Execution requires an approved action, but approval is ${approval.status}.`
        );
      }

      const now = new Date().toISOString();
      const consumed = approvalRequestSchema.parse({
        ...approval,
        status: "consumed",
        consumedAt: now,
        executionId: randomUUID(),
        updatedAt: now
      });

      this.write(consumed);
      return consumed;
    });

    return claim(id);
  }

  private decide(
    input: ApprovalDecisionInput,
    status: "approved" | "rejected",
    rejectionReason?: string
  ): ApprovalRequest {
    const { id, token, tokenSecret, decidedBy, sessionAuthorized } = input;

    if (!token && !sessionAuthorized) {
      throw new ApprovalRepositoryError(403, "An approval token or an authorized session is required.");
    }

    const run = this.db.transaction((approvalId: string) => {
      const approval = this.readById(approvalId);

      if (!approval) {
        throw new ApprovalRepositoryError(404, `Approval not found: ${approvalId}`);
      }

      if (approval.status !== "pending") {
        throw new ApprovalRepositoryError(409, `Approval is already ${approval.status}.`);
      }

      if (token) {
        const tokenPayload = verifyApprovalToken(token, tokenSecret);

        if (
          tokenPayload.approvalId !== approval.id ||
          tokenPayload.requestId !== approval.actionRequest.id ||
          tokenPayload.payloadHash !== approval.decision.payloadHash
        ) {
          throw new ApprovalRepositoryError(403, "Approval token does not match the pending request.");
        }
      }

      const now = new Date().toISOString();
      const next = approvalRequestSchema.parse({
        ...approval,
        decision: status === "approved" ? createExecutableApprovalDecision(approval.decision) : approval.decision,
        status,
        decidedAt: now,
        decidedBy,
        ...(rejectionReason ? { rejectionReason } : {}),
        updatedAt: now
      });

      this.write(next);
      return next;
    });

    return run(id);
  }

  private readById(id: string): ApprovalRequest | undefined {
    const row = this.db.prepare("SELECT data FROM approvals WHERE id = ?").get(id) as
      | { data: string }
      | undefined;

    return row ? approvalRequestSchema.parse(JSON.parse(row.data)) : undefined;
  }

  private write(approval: ApprovalRequest): void {
    this.db
      .prepare("UPDATE approvals SET status = ?, updated_at = ?, data = ? WHERE id = ?")
      .run(approval.status, approval.updatedAt, JSON.stringify(approval), approval.id);
  }
}
