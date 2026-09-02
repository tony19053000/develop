import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { createAgentLatchPolicyEngine, toolActionRequestSchema } from "@launchforge/agentlatch";
import { SqliteApprovalRepository } from "./approvals.js";
import { SqliteAuditRepository } from "./audit.js";
import { openDatabase, type LaunchForgeDatabase } from "./db.js";
import { ProjectNotFoundError, SqliteProjectRepository } from "./storage.js";

let db: LaunchForgeDatabase;

beforeEach(() => {
  db = openDatabase(":memory:");
});

afterEach(() => {
  db.close();
});

describe("SQLite persistence", () => {
  it("persists and reads back a launch project", async () => {
    const projects = new SqliteProjectRepository(db);
    const created = await projects.create({ idea: "Launch an AI study planner for medical students." });

    expect(created.tasks.length).toBeGreaterThan(0);
    expect(await projects.findById(created.id)).toMatchObject({ id: created.id, status: "planning" });
    expect(await projects.list()).toHaveLength(1);
  });

  it("scopes project listing to an owner", async () => {
    const projects = new SqliteProjectRepository(db);
    db.prepare("INSERT INTO users (id, email, display_name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)").run(
      "user-1",
      "founder@example.com",
      "Founder",
      "hash",
      new Date().toISOString()
    );

    const owned = await projects.create({ idea: "Launch an AI study planner for medical students." }, "user-1");
    await projects.create({ idea: "Launch an AI recipe planner for busy families." });

    const ownedProjects = await projects.list("user-1");

    expect(ownedProjects).toHaveLength(1);
    expect(ownedProjects[0]?.id).toBe(owned.id);
    expect(await projects.findOwnerId(owned.id)).toBe("user-1");
    expect(await projects.list()).toHaveLength(2);
  });

  it("rejects mutations against a missing project", async () => {
    const projects = new SqliteProjectRepository(db);

    await expect(projects.markApprovalPending("missing")).rejects.toBeInstanceOf(ProjectNotFoundError);
  });

  it("serializes concurrent project mutations without losing an update", async () => {
    const projects = new SqliteProjectRepository(db);
    const project = await projects.create({ idea: "Launch an AI study planner for medical students." });

    // Both writes touch the same row. With a transaction per mutation, the second reads
    // the first one's committed state instead of overwriting it.
    await Promise.all([projects.markApprovalPending(project.id), projects.markApprovalResolved(project.id, true)]);

    const stored = await projects.findById(project.id);

    expect(stored?.tasks.find((task) => task.id === "approval-boundary")?.status).toBe("complete");
    expect(stored?.status).toBe("active");
  });

  it("stores approvals and enforces single-use consumption under concurrency", async () => {
    const approvals = new SqliteApprovalRepository(db);
    const engine = createAgentLatchPolicyEngine();
    const actionRequest = toolActionRequestSchema.parse({
      projectId: "project-1",
      requestedBy: "backend",
      actionType: "xano.provisionBackend",
      resource: "StudyPilot API",
      payload: { productName: "StudyPilot" },
      reason: "Provision the generated backend."
    });
    const { approval, token } = await approvals.create({
      actionRequest,
      decision: engine.evaluate(actionRequest),
      webOrigin: "http://localhost:5173",
      tokenSecret: "test-secret-value-for-approvals"
    });

    await approvals.approve({
      id: approval.id,
      token,
      tokenSecret: "test-secret-value-for-approvals",
      decidedBy: "founder@example.com"
    });

    const outcomes = await Promise.allSettled([
      approvals.consume(approval.id, "xano.provisionBackend"),
      approvals.consume(approval.id, "xano.provisionBackend")
    ]);

    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1);
    expect((await approvals.findById(approval.id))?.status).toBe("consumed");
  });

  it("filters audit events by project and type and redacts secrets", async () => {
    const audits = new SqliteAuditRepository(db);

    await audits.record({
      projectId: "project-1",
      type: "policy_decision",
      severity: "success",
      actor: "domain",
      action: "namecom.checkAvailability",
      metadata: { apiKey: "super-secret-value" }
    });
    await audits.record({
      projectId: "project-2",
      type: "secure_execution",
      severity: "success",
      actor: "secure-executor",
      action: "xano.provisionBackend"
    });

    const byProject = await audits.list({ projectId: "project-1" });

    expect(byProject).toHaveLength(1);
    expect(byProject[0]?.metadata).toMatchObject({ apiKey: "[REDACTED]" });
    expect(await audits.list({ type: "secure_execution" })).toHaveLength(1);
    expect(await audits.list()).toHaveLength(2);
  });
});
