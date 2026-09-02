import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentLatchPolicyEngine, createApprovalToken, hashPayload } from "@launchforge/agentlatch";
import { createSecureExecutor } from "@launchforge/secure-executor";
import {
  NameComConfigurationError,
  SerpApiConfigurationError
} from "@launchforge/integrations";
import { createApp } from "./app.js";
import { SqliteApprovalRepository } from "./approvals.js";
import { SqliteAuditRepository } from "./audit.js";
import { LocalStaticDeploymentService } from "./deployments.js";
import type { ApiConfig } from "./config.js";
import { EventBus } from "./events.js";
import { SqliteProjectRepository } from "./storage.js";
import { SqliteUserRepository } from "./users.js";
import { buildApprovalNotification } from "./notifications.js";
import { openDatabase, type LaunchForgeDatabase } from "./db.js";

let dataDir: string;
let app: ReturnType<typeof createApp>;
let db: LaunchForgeDatabase;
let api: ReturnType<typeof request.agent>;
let notifications: ReturnType<typeof createRecordingNotificationService>;

const config: ApiConfig = {
  NODE_ENV: "test",
  API_PORT: 4000,
  WEB_ORIGIN: "http://localhost:5173",
  DATA_DIR: "",
  APPROVAL_TOKEN_SECRET: "test-approval-secret-key-12345",
  XANO_WORKSPACE_ID: "workspace-168062",
  XANO_INSTANCE_BASE_URL: "https://x8ki-letl-twmt.n7.xano.io",
  FOXIT_CLIENT_SECRET: "foxit-test-client-secret",
  FOXIT_API_BASE_URL: "https://na1.fusion.foxit.com",
  FOXIT_DOCUMENT_GENERATION_PATH: "/document-generation/api/GenerateDocumentBase64",
  FOXIT_ESIGN_CLIENT_ID: "foxit-esign-client",
  FOXIT_ESIGN_BASE_URL: "https://na1.fusion.foxit.com",
  DEFAULT_SIGNER_EMAIL: "founder@example.com"
};

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "launchforge-sec-"));
  db = openDatabase(":memory:");
  notifications = createRecordingNotificationService();
  app = createApp({
    config: { ...config, DATA_DIR: dataDir },
    projects: new SqliteProjectRepository(db),
    events: new EventBus(),
    audits: new SqliteAuditRepository(db),
    users: new SqliteUserRepository(db),
    notifications,
    orchestrator: {
      planLaunch: vi.fn(async (input: { projectId: string; idea: string }) => ({
        projectId: input.projectId,
        objective: "Test objective",
        summary: "Test summary",
        steps: [
          { id: "orchestrator-plan", agent: "orchestrator" as const, title: "Create launch plan", dependsOn: [], status: "complete" as const }
        ],
        createdAt: "2026-08-31T00:00:00.000Z"
      }))
    },
    marketBrand: {
      research: vi.fn(async () => {
        throw new SerpApiConfigurationError("SERPAPI_API_KEY is required to run real market research.");
      })
    },
    domain: {
      research: vi.fn(async () => {
        throw new NameComConfigurationError("NAMECOM_USERNAME and NAMECOM_API_TOKEN are required to search domains.");
      })
    },
    websiteProduct: {
      generate: vi.fn(async (input) => ({
        id: "website-1",
        projectId: input.projectId,
        productName: input.productName,
        tagline: input.tagline,
        previewPath: "index.html",
        files: [{ path: "index.html", contentType: "text/html", contents: "<html><body>Website</body></html>" }],
        validation: { passed: true, checks: [] },
        deployment: { buildCommand: "none", outputDirectory: ".", requiredEnvironment: [] },
        generatedAt: "2026-08-31T00:00:00.000Z"
      }))
    },
    backend: {
      plan: vi.fn(async (input) => ({
        id: "backend-1",
        projectId: input.projectId,
        productName: input.productName,
        mode: "planned" as const,
        tables: [{ name: "waitlist", description: "Waitlist leads", fields: [{ name: "email", type: "email" as const, required: true, description: "Email" }] }],
        endpoints: [{ name: "Join Waitlist", verb: "POST" as const, path: "/waitlist", tableName: "waitlist", description: "Join waitlist", xanoScript: "script" }],
        frontendConnection: { environmentVariable: "VITE_API_URL", clientFilePath: "src/api.ts", usage: "API" },
        generatedAt: "2026-08-31T00:00:00.000Z",
        updatedAt: "2026-08-31T00:00:00.000Z"
      }))
    },
    document: {
      prepare: vi.fn(async (input) => ({
        id: "doc-artifact-1",
        projectId: input.projectId,
        productName: "ContractAI",
        provider: "foxit" as const,
        status: "prepared" as const,
        documents: [
          { id: "doc-1", type: "founder_launch_brief" as const, title: "Brief", fileName: "brief.pdf", contentType: "application/pdf", markdown: "# Brief", generatedAt: "2026-08-31T00:00:00.000Z" }
        ],
        validation: { passed: true, checks: [] },
        generatedAt: "2026-08-31T00:00:00.000Z",
        updatedAt: "2026-08-31T00:00:00.000Z"
      }))
    },
    createXanoClient: () => ({
      provisionBackend: vi.fn(async (input) => ({
        id: "workspace-168062:430757",
        workspaceId: "168062",
        apiGroup: { id: 430757, name: input.apiGroupName, canonical: "contractai_api" },
        tables: input.tables.map((table, index) => ({ id: 884783 + index, name: table.name, guid: `table-${index}` })),
        endpoints: input.endpoints.map((endpoint, index) => ({
          id: 4032650 + index,
          name: endpoint.name,
          verb: endpoint.verb,
          path: endpoint.path,
          guid: `endpoint-${index}`
        })),
        provisionedAt: "2026-08-31T00:00:00.000Z"
      }))
    }),
    createFoxitClient: () => ({
      generateDocument: vi.fn(async () => ({
        id: "foxit-doc-123",
        downloadUrl: "http://localhost:4000/documents/proj/brief.pdf",
        base64FileString: Buffer.from("%PDF-1.4 Fake PDF Content").toString("base64")
      }))
    }),
    createFoxitESignClient: () => ({
      createDraftEnvelope: vi.fn(async () => ({
        foxitEnvelopeId: "envelope-123",
        foxitEmbeddedSessionUrl: "https://example.foxit.com/sign/123"
      })),
      getEnvelopeStatus: vi.fn(async () => ({
        foxitEnvelopeId: "envelope-123",
        status: "executed" as const
      }))
    }),
    agentLatch: createAgentLatchPolicyEngine(),
    approvals: new SqliteApprovalRepository(db),
    secureExecutor: createSecureExecutor(
      { mode: "development", allowedSecretNames: ["NAMECOM_USERNAME", "NAMECOM_API_TOKEN", "XANO_API_KEY", "FOXIT_CLIENT_SECRET"] },
      createAgentLatchPolicyEngine(),
      { resolve: async (name: string) => ({ name, value: `test-secret-value-for-${name}` }) }
    ),
    deployments: new LocalStaticDeploymentService(dataDir)
  });

  api = await signedInAgent();
});

afterEach(async () => {
  vi.restoreAllMocks();
  db.close();
  await rm(dataDir, { recursive: true, force: true });
});

/**
 * Signs up and returns a supertest agent that carries the session cookie. Every
 * project-scoped and privileged route requires an authenticated owner.
 */
async function signedInAgent(email = "founder@example.com") {
  const agent = request.agent(app);
  await agent
    .post("/api/auth/sign-up")
    .send({ email, password: "launchforge-test-password", displayName: "Founder" })
    .expect(201);
  return agent;
}

/**
 * Captures approval notifications instead of sending them, so tests can assert on the
 * emailed link without a mail server.
 */
function createRecordingNotificationService() {
  const sent: { to: string; subject: string; approvalUrl: string }[] = [];
  return {
    transport: "log" as const,
    sent,
    sendApprovalRequest: vi.fn(async (input: { approval: ApprovalRequest; token: string; recipient: string }) => {
      const notification = buildApprovalNotification(input);
      sent.push({ to: notification.to, subject: notification.subject, approvalUrl: notification.approvalUrl });
      return notification;
    })
  };
}

describe("Phase 17 - Full Security & Failure Testing", () => {
  it("1. Rejects un-approved protected registration or provisioning bypass attempts", async () => {
    const projectResponse = await api
      .post("/api/projects")
      .send({ idea: "Launch an AI contract-review service for early startups." })
      .expect(201);
    const projectId = projectResponse.body.project.id;

    // Missing approval ID
    const missingApprovalResponse = await api
      .post("/api/secure-executions/namecom/register-domain")
      .send({ projectId })
      .expect(400);

    expect(missingApprovalResponse.body.error).toContain("Approval id is required");

    const missingXanoResponse = await api
      .post("/api/secure-executions/xano/provision-backend")
      .send({ projectId })
      .expect(400);

    expect(missingXanoResponse.body.error).toContain("Approval id is required");

    // Pending approval (unapproved)
    const createApprovalResponse = await api
      .post("/api/approvals")
      .send({
        projectId,
        requestedBy: "domain",
        actionType: "namecom.registerDomain",
        resource: "contractai.com",
        payload: { domainName: "contractai.com", years: 1, price: 12.99 },
        reason: "Register domain"
      })
      .expect(201);

    const pendingApprovalId = createApprovalResponse.body.approval.id;

    const unapprovedExecResponse = await api
      .post("/api/secure-executions/namecom/register-domain")
      .send({ projectId, approvalId: pendingApprovalId });

    expect(unapprovedExecResponse.status).toBeGreaterThanOrEqual(400);
    expect(unapprovedExecResponse.body.error).toContain("requires an approved action");
  });

  it("2. Rejects forged approval tokens and signature tampering", async () => {
    const projectResponse = await api
      .post("/api/projects")
      .send({ idea: "Launch an AI contract-review service for early startups." })
      .expect(201);
    const projectId = projectResponse.body.project.id;

    const approvalResponse = await api
      .post("/api/approvals")
      .send({
        projectId,
        requestedBy: "backend",
        actionType: "xano.provisionBackend",
        resource: "ContractAI Backend",
        payload: { workspaceId: "168062", productName: "ContractAI" },
        reason: "Provision Xano backend"
      })
      .expect(201);

    const approvalId = approvalResponse.body.approval.id;
    const validToken = approvalResponse.body.token;

    // Tampered token signature
    const tamperedToken = `${validToken}tampered`;

    const forgedApproveResponse = await api
      .post(`/api/approvals/${approvalId}/approve`)
      .send({ token: tamperedToken, decidedBy: "attacker@example.com" })
      .expect(403);

    expect(forgedApproveResponse.body.error).toContain("Approval token signature is invalid");

    // Token signed with wrong secret
    const wrongSecretToken = createApprovalToken(
      {
        approvalId,
        requestId: approvalResponse.body.approval.actionRequest.id,
        payloadHash: approvalResponse.body.approval.decision.payloadHash,
        expiresAt: approvalResponse.body.approval.tokenExpiresAt
      },
      "wrong-secret-key-12345"
    );

    const wrongSecretResponse = await api
      .post(`/api/approvals/${approvalId}/approve`)
      .send({ token: wrongSecretToken, decidedBy: "attacker@example.com" })
      .expect(403);

    expect(wrongSecretResponse.body.error).toContain("Approval token signature is invalid");
  });

  it("3. Enforces single-use approval token & replay protection", async () => {
    const projectResponse = await api
      .post("/api/projects")
      .send({ idea: "Launch an AI contract-review service for early startups." })
      .expect(201);
    const projectId = projectResponse.body.project.id;

    const approvalResponse = await api
      .post("/api/approvals")
      .send({
        projectId,
        requestedBy: "backend",
        actionType: "xano.provisionBackend",
        resource: "ContractAI Backend",
        payload: { workspaceId: "168062", productName: "ContractAI" },
        reason: "Provision Xano backend"
      })
      .expect(201);

    const approvalId = approvalResponse.body.approval.id;
    const token = approvalResponse.body.token;

    // First approve call succeeds
    await api
      .post(`/api/approvals/${approvalId}/approve`)
      .send({ token, decidedBy: "founder@example.com" })
      .expect(200);

    // Replay approve call returns 409 Conflict
    const replayApproveResponse = await api
      .post(`/api/approvals/${approvalId}/approve`)
      .send({ token, decidedBy: "attacker@example.com" })
      .expect(409);

    expect(replayApproveResponse.body.error).toContain("already approved");

    // Replay reject call returns 409 Conflict
    const replayRejectResponse = await api
      .post(`/api/approvals/${approvalId}/reject`)
      .send({ token, decidedBy: "attacker@example.com", reason: "Late reject" })
      .expect(409);

    expect(replayRejectResponse.body.error).toContain("already approved");
  });

  it("4. Rejects expired approval tokens", async () => {
    const projectResponse = await api
      .post("/api/projects")
      .send({ idea: "Launch an AI contract-review service for early startups." })
      .expect(201);
    const projectId = projectResponse.body.project.id;

    const approvalResponse = await api
      .post("/api/approvals")
      .send({
        projectId,
        requestedBy: "domain",
        actionType: "namecom.registerDomain",
        resource: "contractai.com",
        payload: { domainName: "contractai.com", years: 1, price: 12.99 },
        reason: "Register domain"
      })
      .expect(201);

    const approvalId = approvalResponse.body.approval.id;

    // Token with past expiration date
    const expiredToken = createApprovalToken(
      {
        approvalId,
        requestId: approvalResponse.body.approval.actionRequest.id,
        payloadHash: approvalResponse.body.approval.decision.payloadHash,
        expiresAt: "2020-01-01T00:00:00.000Z"
      },
      config.APPROVAL_TOKEN_SECRET
    );

    const expiredApproveResponse = await api
      .post(`/api/approvals/${approvalId}/approve`)
      .send({ token: expiredToken, decidedBy: "founder@example.com" })
      .expect(403);

    expect(expiredApproveResponse.body.error).toContain("Approval token has expired");
  });

  it("5. Rejects execution attempts with altered payload hashes", async () => {
    const projectResponse = await api
      .post("/api/projects")
      .send({ idea: "Launch an AI contract-review service for early startups." })
      .expect(201);
    const projectId = projectResponse.body.project.id;

    const approvalResponse = await api
      .post("/api/approvals")
      .send({
        projectId,
        requestedBy: "domain",
        actionType: "namecom.registerDomain",
        resource: "contractai.com",
        payload: { domainName: "contractai.com", years: 1, price: 12.99 },
        reason: "Register domain"
      })
      .expect(201);

    const approvalId = approvalResponse.body.approval.id;

    // Token generated for a different payload hash
    const alteredPayloadToken = createApprovalToken(
      {
        approvalId,
        requestId: approvalResponse.body.approval.actionRequest.id,
        payloadHash: hashPayload({ domainName: "contractai.com", years: 1, price: 999.99 }),
        expiresAt: approvalResponse.body.approval.tokenExpiresAt
      },
      config.APPROVAL_TOKEN_SECRET
    );

    const alteredPayloadResponse = await api
      .post(`/api/approvals/${approvalId}/approve`)
      .send({ token: alteredPayloadToken, decidedBy: "founder@example.com" })
      .expect(403);

    expect(alteredPayloadResponse.body.error).toContain("Approval token does not match the pending request");
  });

  it("6. Verifies raw secrets are never exposed in audit logs or API output", async () => {
    const secretValue = "super-secret-key-that-must-never-leak-12345";

    const evalResponse = await api
      .post("/api/agentlatch/evaluate")
      .send({
        projectId: "proj-sec-check",
        requestedBy: "backend",
        actionType: "xano.provisionBackend",
        resource: "Sensitive resource",
        payload: { apiKey: secretValue, clientSecret: secretValue, token: secretValue },
        reason: "Security check for secret leakage"
      })
      .expect(200);

    // Response must not contain the raw secret
    expect(JSON.stringify(evalResponse.body)).not.toContain(secretValue);

    // Audit events endpoint response must not contain raw secret
    const auditResponse = await api
      .get("/api/audit-events?projectId=proj-sec-check")
      .expect(200);

    expect(JSON.stringify(auditResponse.body)).not.toContain(secretValue);
    expect(auditResponse.body.auditEvents[0].redacted).toBe(true);
  });

  it("7. Gracefully handles sponsor API configuration and HTTP errors", async () => {
    const projectResponse = await api
      .post("/api/projects")
      .send({ idea: "Launch an AI contract-review service for early startups." })
      .expect(201);
    const projectId = projectResponse.body.project.id;

    // Market research throws SerpApiConfigurationError -> 424 Dependency Failed
    const serpApiResponse = await api
      .post(`/api/projects/${projectId}/research/market`)
      .expect(424);

    expect(serpApiResponse.body.error).toContain("SERPAPI_API_KEY is required");

    // Domain research throws NameComConfigurationError -> 424 Dependency Failed
    const nameComResponse = await api
      .post(`/api/projects/${projectId}/research/domains`)
      .expect(424);

    expect(nameComResponse.body.error).toContain("NAMECOM_USERNAME and NAMECOM_API_TOKEN are required");
  });

  it("8. Preserves project state on task error without data corruption", async () => {
    const projectResponse = await api
      .post("/api/projects")
      .send({ idea: "Launch an AI contract-review service for early startups." })
      .expect(201);
    const projectId = projectResponse.body.project.id;

    // Run failing research route
    await api.post(`/api/projects/${projectId}/research/market`).expect(424);

    // Fetch project state; existing state and tasks are intact
    const fetchedProject = await api.get(`/api/projects/${projectId}`).expect(200);

    expect(fetchedProject.body.project.id).toBe(projectId);
    expect(fetchedProject.body.project.tasks).toBeDefined();
    expect(fetchedProject.body.project.tasks.length).toBeGreaterThan(0);
  });

  it("9. Enforces human-only signature boundary for AI send attempts", async () => {
    const projectResponse = await api
      .post("/api/projects")
      .send({ idea: "Launch an AI contract-review service for early startups." })
      .expect(201);
    const projectId = projectResponse.body.project.id;

    await api.post(`/api/projects/${projectId}/documents`).expect(200);
    await api.post(`/api/projects/${projectId}/esign/prepare`).expect(200);

    const sendAttemptResponse = await api
      .post(`/api/projects/${projectId}/esign/send-attempt`)
      .expect(409);

    expect(sendAttemptResponse.body.decision.decision).toBe("HUMAN_ONLY");
    expect(sendAttemptResponse.body.decision.executable).toBe(false);
    expect(sendAttemptResponse.body.error).toContain("Foxit eSign send is human-only");
  });

  it("19. Requires approval and single-use consumption for DNS changes", async () => {
    const projectResponse = await api
      .post("/api/projects")
      .send({ idea: "Launch an AI contract-review service for early startups." })
      .expect(201);
    const projectId = projectResponse.body.project.id;

    const dnsPayload = {
      domainName: "contractai.dev",
      host: "www",
      type: "CNAME",
      answer: "launchforge.example",
      ttl: 300
    };

    const decision = await api
      .post("/api/agentlatch/evaluate")
      .send({
        projectId,
        requestedBy: "domain",
        actionType: "namecom.updateDns",
        resource: "contractai.dev",
        payload: dnsPayload,
        reason: "Point the launch site at hosting."
      })
      .expect(200);

    // DNS is an infrastructure change, so it must never be auto-allowed.
    expect(decision.body.decision.decision).toBe("APPROVAL_REQUIRED");
    expect(decision.body.decision.executable).toBe(false);

    const approvalResponse = await api
      .post("/api/approvals")
      .send({
        projectId,
        requestedBy: "domain",
        actionType: "namecom.updateDns",
        resource: "contractai.dev",
        payload: dnsPayload,
        reason: "Point the launch site at hosting."
      })
      .expect(201);
    const approvalId = approvalResponse.body.approval.id;

    // Unapproved execution is refused.
    await api
      .post("/api/secure-executions/namecom/update-dns")
      .send({ approvalId })
      .expect(409);

    await api
      .post(`/api/approvals/${approvalId}/approve`)
      .send({ token: approvalResponse.body.token, decidedBy: "founder@example.com" })
      .expect(200);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          id: 42,
          domainName: "contractai.dev",
          host: "www",
          fqdn: "www.contractai.dev.",
          type: "CNAME",
          answer: "launchforge.example",
          ttl: 300
        })
      }))
    );

    const executed = await api
      .post("/api/secure-executions/namecom/update-dns")
      .send({ approvalId })
      .expect(200);

    expect(executed.body.receipt.result.dnsRecordCreated).toBe(true);
    expect(executed.body.receipt.evidenceVerified).toBe(false);

    // The approval is spent; a replay cannot write a second record.
    const replay = await api
      .post("/api/secure-executions/namecom/update-dns")
      .send({ approvalId })
      .expect(409);

    expect(replay.body.error).toContain("already authorized an execution");
  });

  it("10. Enforces evidenceVerified: false for local development execution", async () => {
    const projectResponse = await api
      .post("/api/projects")
      .send({ idea: "Launch an AI contract-review service for early startups." })
      .expect(201);
    const projectId = projectResponse.body.project.id;

    // Generate Foxit documents
    const docResponse = await api
      .post(`/api/projects/${projectId}/documents`)
      .expect(200);

    expect(docResponse.body.receipt.mode).toBe("development");
    expect(docResponse.body.receipt.evidenceVerified).toBe(false);

    // Verify audit event reflects evidenceVerified: false
    const auditResponse = await api
      .get(`/api/audit-events?projectId=${projectId}&type=secure_execution`)
      .expect(200);

    expect(auditResponse.body.auditEvents[0].evidenceVerified).toBe(false);
  });

  it("11. Consumes an approval so one approval cannot authorize two executions", async () => {
    const { approvalId } = await createApprovedXanoApproval();

    const first = await api
      .post("/api/secure-executions/xano/provision-backend")
      .send({ approvalId })
      .expect(200);

    expect(first.body.receipt.result.provisioned).toBe(true);

    const replay = await api
      .post("/api/secure-executions/xano/provision-backend")
      .send({ approvalId })
      .expect(409);

    expect(replay.body.error).toContain("already authorized an execution");

    const approvalsResponse = await api.get("/api/approvals").expect(200);
    const stored = approvalsResponse.body.approvals.find(
      (approval: { id: string }) => approval.id === approvalId
    );

    expect(stored.status).toBe("consumed");
    expect(stored.consumedAt).toEqual(expect.any(String));
  });

  it("12. Allows only one execution when the same approval is executed concurrently", async () => {
    const { approvalId } = await createApprovedXanoApproval();

    const responses = await Promise.all([
      api.post("/api/secure-executions/xano/provision-backend").send({ approvalId }),
      api.post("/api/secure-executions/xano/provision-backend").send({ approvalId }),
      api.post("/api/secure-executions/xano/provision-backend").send({ approvalId })
    ]);

    const statuses = responses.map((response) => response.status).sort();

    expect(statuses).toEqual([200, 409, 409]);
  });

  it("13. Rejects execution of an approval that was never approved", async () => {
    const { approvalId } = await createXanoApproval();

    const response = await api
      .post("/api/secure-executions/xano/provision-backend")
      .send({ approvalId })
      .expect(409);

    expect(response.body.error).toContain("requires an approved action");
  });

  it("14. Rejects an approval used for a different action type than it authorized", async () => {
    const { approvalId } = await createApprovedXanoApproval();

    const response = await api
      .post("/api/secure-executions/namecom/register-domain")
      .send({ approvalId })
      .expect(409);

    expect(response.body.error).toContain("not namecom.registerDomain");
  });

  it("15. Rejects unauthenticated access to every consequential route", async () => {
    const anonymous = request(app);

    await anonymous.get("/api/projects").expect(401);
    await anonymous.post("/api/projects").send({ idea: "Launch an AI tutor for high school students." }).expect(401);
    await anonymous.get("/api/approvals").expect(401);
    await anonymous.get("/api/audit-events").expect(401);
    await anonymous.post("/api/agentlatch/evaluate").send({}).expect(401);
    await anonymous.post("/api/secure-executions/dry-run").send({}).expect(401);
    await anonymous.post("/api/secure-executions/namecom/register-domain").send({}).expect(401);
    await anonymous.post("/api/secure-executions/xano/provision-backend").send({}).expect(401);
  });

  it("16. Prevents one account from reading or acting on another account's project", async () => {
    const ownerResponse = await api
      .post("/api/projects")
      .send({ idea: "Launch an AI contract-review service for early startups." })
      .expect(201);
    const projectId = ownerResponse.body.project.id;

    const intruder = await signedInAgent("intruder@example.com");

    await intruder.get(`/api/projects/${projectId}`).expect(403);
    await intruder.post(`/api/projects/${projectId}/orchestrate`).expect(403);
    await intruder.post(`/api/projects/${projectId}/website`).expect(403);
    await intruder.post(`/api/projects/${projectId}/documents`).expect(403);

    // The intruder's own project list must not leak the owner's project.
    const intruderProjects = await intruder.get("/api/projects").expect(200);

    expect(intruderProjects.body.projects).toHaveLength(0);
  });

  it("17. Never returns a password hash or session id in an auth response", async () => {
    const signUp = await request(app)
      .post("/api/auth/sign-up")
      .send({ email: "hash-check@example.com", password: "launchforge-test-password" })
      .expect(201);

    const serialized = JSON.stringify(signUp.body);

    expect(serialized).not.toContain("scrypt$");
    expect(serialized).not.toContain("password");
    expect(signUp.body.user).toMatchObject({ email: "hash-check@example.com" });

    // The session travels only in an httpOnly cookie.
    const cookie = signUp.headers["set-cookie"][0];

    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
  });

  it("18. Rejects a wrong password with the same message as an unknown account", async () => {
    await request(app)
      .post("/api/auth/sign-up")
      .send({ email: "real-user@example.com", password: "launchforge-test-password" })
      .expect(201);

    const wrongPassword = await request(app)
      .post("/api/auth/sign-in")
      .send({ email: "real-user@example.com", password: "not-the-right-password" })
      .expect(401);

    const unknownAccount = await request(app)
      .post("/api/auth/sign-in")
      .send({ email: "no-such-user@example.com", password: "not-the-right-password" })
      .expect(401);

    expect(wrongPassword.body.error).toBe(unknownAccount.body.error);
  });

});

function backendArtifactPayload(projectId: string): Record<string, unknown> {
  return {
    id: "backend-1",
    projectId,
    productName: "ContractAI",
    mode: "planned",
    tables: [
      {
        name: "waitlist",
        description: "Waitlist leads",
        fields: [{ name: "email", type: "email", required: true, description: "Email" }]
      }
    ],
    endpoints: [
      {
        name: "Join Waitlist",
        verb: "POST",
        path: "/waitlist",
        tableName: "waitlist",
        description: "Join waitlist",
        xanoScript: "script"
      }
    ],
    frontendConnection: {
      environmentVariable: "VITE_API_URL",
      clientFilePath: "src/api.ts",
      usage: "API"
    },
    generatedAt: "2026-08-31T00:00:00.000Z",
    updatedAt: "2026-08-31T00:00:00.000Z"
  };
}

async function createXanoApproval(): Promise<{ projectId: string; approvalId: string; token: string }> {
  const projectResponse = await api
    .post("/api/projects")
    .send({ idea: "Launch an AI contract-review service for early startups." })
    .expect(201);
  const projectId = projectResponse.body.project.id;

  const approvalResponse = await api
    .post("/api/approvals")
    .send({
      projectId,
      requestedBy: "backend",
      actionType: "xano.provisionBackend",
      resource: "ContractAI API",
      payload: backendArtifactPayload(projectId),
      reason: "Provision Xano backend"
    })
    .expect(201);

  return {
    projectId,
    approvalId: approvalResponse.body.approval.id,
    token: approvalResponse.body.token
  };
}

async function createApprovedXanoApproval(): Promise<{ projectId: string; approvalId: string }> {
  const { projectId, approvalId, token } = await createXanoApproval();

  await api
    .post(`/api/approvals/${approvalId}/approve`)
    .send({ token, decidedBy: "founder@example.com" })
    .expect(200);

  return { projectId, approvalId };
}
