import { z } from "zod";

export const launchProjectStatusSchema = z.enum([
  "draft",
  "planning",
  "active",
  "waiting_for_approval",
  "completed",
  "failed"
]);

export const agentTaskStatusSchema = z.enum([
  "waiting",
  "running",
  "blocked",
  "complete",
  "failed"
]);

export const agentRoleSchema = z.enum([
  "orchestrator",
  "market_brand",
  "domain",
  "agentlatch",
  "website",
  "backend",
  "deployment",
  "document"
]);

export const agentEventLevelSchema = z.enum(["info", "success", "warning", "error"]);

export const createLaunchProjectSchema = z.object({
  idea: z.string().trim().min(10, "Describe the startup idea in at least 10 characters.").max(1000)
});

export const workflowStepSchema = z.object({
  id: z.string(),
  agent: agentRoleSchema,
  title: z.string(),
  /** Why this step matters for this particular launch. Written by the Orchestrator. */
  rationale: z.string().optional(),
  dependsOn: z.array(z.string()),
  status: agentTaskStatusSchema
});

export const launchWorkflowPlanSchema = z.object({
  projectId: z.string(),
  objective: z.string(),
  summary: z.string(),
  steps: z.array(workflowStepSchema).min(1),
  createdAt: z.string().datetime()
});

export const evidenceKindSchema = z.enum(["product", "article", "noise"]);

export const researchResultSchema = z.object({
  title: z.string(),
  link: z.string().url(),
  snippet: z.string().default(""),
  source: z.string().default("SerpApi"),
  /**
   * What this result actually is. Search returns tutorials and forum threads alongside
   * real products; only `product` results belong in a competitor list.
   */
  kind: evidenceKindSchema.optional()
});

/** A claim paired with the search results that support it. */
export const citedClaimSchema = z.object({
  value: z.string(),
  sources: z.array(z.string().url()).default([])
});

/**
 * How well-founded a claim is.
 *
 * Search snippets rarely contain real prices or feature lists, so a claim derived from
 * them is an inference, not evidence, and is labelled as such rather than presented as
 * fact to the agents downstream.
 */
export const claimBasisSchema = z.enum(["evidence", "inference", "unknown"]);

export const launchDecisionsSchema = z.object({
  niche: citedClaimSchema,
  differentiation: citedClaimSchema,
  mustHaveFeatures: z.array(citedClaimSchema).default([]),
  pricingDirection: z.object({
    value: z.string(),
    basis: claimBasisSchema,
    sources: z.array(z.string().url()).default([])
  }),
  namesToAvoid: z.array(z.string()).default([]),
  nameCandidates: z.array(z.string()).default([])
});

export const ideaAnalysisSchema = z.object({
  category: z.string(),
  problem: z.string(),
  targetUsers: z.array(z.string()).default([]),
  likelyCompetitors: z.array(z.string()).default([])
});

export const marketResearchSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  idea: z.string(),
  queries: z.array(z.string()).min(1),
  competitors: z.array(researchResultSchema),
  marketSignals: z.array(researchResultSchema),
  namingConflicts: z.array(researchResultSchema),
  brand: z.object({
    name: z.string(),
    tagline: z.string(),
    description: z.string(),
    targetUsers: z.array(z.string()),
    positioning: z.string()
  }),
  evidenceSummary: z.string(),
  /** What the agent understood before searching, which is what shaped the queries. */
  ideaAnalysis: ideaAnalysisSchema.optional(),
  /** Concrete launch decisions, each carrying the sources that support it. */
  decisions: launchDecisionsSchema.optional(),
  /** What the research could not establish. Stated rather than invented. */
  unknowns: z.array(z.string()).default([]),
  generatedAt: z.string().datetime()
});

export const domainCandidateSchema = z.object({
  domainName: z.string(),
  sld: z.string(),
  tld: z.string(),
  purchasable: z.boolean(),
  premium: z.boolean(),
  purchaseType: z.string(),
  purchasePrice: z.number().nullable(),
  renewalPrice: z.number().nullable(),
  reason: z.string().default(""),
  score: z.number().min(0).max(100),
  recommendation: z.string()
});

export const domainResearchSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  brandName: z.string(),
  checkedDomains: z.array(z.string()).min(1),
  candidates: z.array(domainCandidateSchema),
  recommendedDomain: domainCandidateSchema.optional(),
  generatedAt: z.string().datetime()
});

export const websiteFileSchema = z.object({
  path: z.string().min(1),
  contentType: z.string().min(1),
  contents: z.string().min(1)
});

export const websiteValidationSchema = z.object({
  passed: z.boolean(),
  checks: z.array(
    z.object({
      name: z.string(),
      passed: z.boolean(),
      message: z.string()
    })
  )
});

export const websiteArtifactSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  productName: z.string(),
  tagline: z.string(),
  domainName: z.string().optional(),
  previewPath: z.string(),
  files: z.array(websiteFileSchema).min(1),
  validation: websiteValidationSchema,
  deployment: z.object({
    buildCommand: z.string(),
    outputDirectory: z.string(),
    requiredEnvironment: z.array(z.string())
  }),
  generatedAt: z.string().datetime()
});

export const backendFieldSchema = z.object({
  name: z.string().min(1),
  type: z.enum(["int", "text", "email", "bool", "timestamp", "json"]),
  required: z.boolean(),
  description: z.string()
});

export const backendTableSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  fields: z.array(backendFieldSchema).min(1)
});

export const backendEndpointSchema = z.object({
  name: z.string().min(1),
  verb: z.enum(["GET", "POST", "PUT", "DELETE"]),
  path: z.string().min(1),
  tableName: z.string().min(1),
  description: z.string(),
  xanoScript: z.string().min(1)
});

export const xanoProvisioningSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  apiGroup: z.object({
    id: z.number().optional(),
    name: z.string(),
    canonical: z.string().optional(),
    documentationUrl: z.string().url().optional()
  }),
  tables: z.array(
    z.object({
      id: z.number().optional(),
      name: z.string(),
      guid: z.string().optional()
    })
  ),
  endpoints: z.array(
    z.object({
      id: z.number().optional(),
      name: z.string(),
      verb: z.string(),
      path: z.string(),
      guid: z.string().optional()
    })
  ),
  provisionedAt: z.string().datetime()
});

export const backendArtifactSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  productName: z.string(),
  mode: z.enum(["planned", "provisioned"]),
  tables: z.array(backendTableSchema).min(1),
  endpoints: z.array(backendEndpointSchema).min(1),
  frontendConnection: z.object({
    environmentVariable: z.string(),
    clientFilePath: z.string(),
    usage: z.string()
  }),
  provisioning: xanoProvisioningSchema.optional(),
  generatedAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});

export const deploymentHealthCheckSchema = z.object({
  name: z.string(),
  passed: z.boolean(),
  message: z.string(),
  checkedAt: z.string().datetime()
});

export const deploymentRecordSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  websiteArtifactId: z.string(),
  environment: z.enum(["local_static"]),
  status: z.enum(["deploying", "healthy", "failed"]),
  url: z.string().url(),
  files: z.array(
    z.object({
      path: z.string(),
      contentType: z.string(),
      size: z.number().int().nonnegative()
    })
  ),
  healthChecks: z.array(deploymentHealthCheckSchema),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});

export const founderDocumentTypeSchema = z.enum([
  "founder_launch_brief",
  "investor_one_pager",
  "technical_delivery_summary"
]);

export const generatedDocumentSchema = z.object({
  id: z.string(),
  type: founderDocumentTypeSchema,
  title: z.string(),
  fileName: z.string(),
  contentType: z.string(),
  markdown: z.string().min(1),
  foxitDocumentId: z.string().optional(),
  downloadUrl: z.string().url().optional(),
  size: z.number().int().nonnegative().optional(),
  generatedAt: z.string().datetime()
});

export const documentArtifactSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  productName: z.string(),
  provider: z.enum(["foxit"]),
  status: z.enum(["prepared", "generated"]),
  documents: z.array(generatedDocumentSchema).min(1),
  validation: z.object({
    passed: z.boolean(),
    checks: z.array(
      z.object({
        name: z.string(),
        passed: z.boolean(),
        message: z.string()
      })
    )
  }),
  receiptId: z.string().optional(),
  generatedAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});

export const foxitESignStatusSchema = z.enum(["prepared", "human_action_required", "shared", "completed", "executed"]);

export const foxitESignPackageSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  productName: z.string(),
  status: foxitESignStatusSchema,
  humanOnly: z.literal(true),
  documents: z.array(
    z.object({
      documentId: z.string(),
      title: z.string(),
      fileName: z.string(),
      downloadUrl: z.string().url()
    })
  ),
  signer: z.object({
    role: z.string(),
    email: z.string().email().optional(),
    permission: z.literal("FILL_FIELDS_AND_SIGN")
  }),
  foxitEnvelopeId: z.string().optional(),
  foxitEmbeddedSessionUrl: z.string().url().optional(),
  auditNote: z.string(),
  preparedAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});

export const agentTaskSchema = z.object({
  id: z.string(),
  agent: agentRoleSchema,
  title: z.string(),
  /** Why this step matters for this launch, as written by the Orchestrator. */
  rationale: z.string().optional(),
  status: agentTaskStatusSchema,
  updatedAt: z.string().datetime()
});

export const agentEventSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  agent: agentRoleSchema,
  level: agentEventLevelSchema,
  message: z.string(),
  createdAt: z.string().datetime()
});

export const auditEventTypeSchema = z.enum([
  "agent_event",
  "policy_decision",
  "approval_created",
  "approval_decided",
  "secure_execution",
  "sponsor_action",
  "security_boundary"
]);

export const auditEventSeveritySchema = z.enum(["info", "success", "warning", "error"]);

export const auditEventSchema = z.object({
  id: z.string(),
  projectId: z.string().optional(),
  type: auditEventTypeSchema,
  severity: auditEventSeveritySchema,
  actor: z.string(),
  action: z.string(),
  resource: z.string().optional(),
  decision: z.string().optional(),
  evidenceVerified: z.boolean().optional(),
  redacted: z.literal(true),
  metadata: z.record(z.unknown()).default({}),
  createdAt: z.string().datetime()
});

export const launchProjectSchema = z.object({
  id: z.string(),
  idea: z.string(),
  name: z.string(),
  status: launchProjectStatusSchema,
  progress: z.number().min(0).max(100),
  tasks: z.array(agentTaskSchema),
  marketResearch: marketResearchSchema.optional(),
  domainResearch: domainResearchSchema.optional(),
  websiteArtifact: websiteArtifactSchema.optional(),
  backendArtifact: backendArtifactSchema.optional(),
  deploymentRecord: deploymentRecordSchema.optional(),
  documentArtifact: documentArtifactSchema.optional(),
  foxitESignPackage: foxitESignPackageSchema.optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});

export const launchProjectListSchema = z.array(launchProjectSchema);
export const auditEventListSchema = z.array(auditEventSchema);

export type AuditEvent = z.infer<typeof auditEventSchema>;
export type AuditEventSeverity = z.infer<typeof auditEventSeveritySchema>;
export type AuditEventType = z.infer<typeof auditEventTypeSchema>;
export type AgentEvent = z.infer<typeof agentEventSchema>;
export type AgentEventLevel = z.infer<typeof agentEventLevelSchema>;
export type AgentRole = z.infer<typeof agentRoleSchema>;
export type AgentTask = z.infer<typeof agentTaskSchema>;
export type AgentTaskStatus = z.infer<typeof agentTaskStatusSchema>;
export type CreateLaunchProjectInput = z.infer<typeof createLaunchProjectSchema>;
export type DomainCandidate = z.infer<typeof domainCandidateSchema>;
export type DomainResearch = z.infer<typeof domainResearchSchema>;
export type BackendArtifact = z.infer<typeof backendArtifactSchema>;
export type BackendEndpoint = z.infer<typeof backendEndpointSchema>;
export type BackendField = z.infer<typeof backendFieldSchema>;
export type BackendTable = z.infer<typeof backendTableSchema>;
export type DeploymentHealthCheck = z.infer<typeof deploymentHealthCheckSchema>;
export type DeploymentRecord = z.infer<typeof deploymentRecordSchema>;
export type DocumentArtifact = z.infer<typeof documentArtifactSchema>;
export type FounderDocumentType = z.infer<typeof founderDocumentTypeSchema>;
export type FoxitESignPackage = z.infer<typeof foxitESignPackageSchema>;
export type FoxitESignStatus = z.infer<typeof foxitESignStatusSchema>;
export type GeneratedDocument = z.infer<typeof generatedDocumentSchema>;
export type LaunchProject = z.infer<typeof launchProjectSchema>;
export type LaunchProjectStatus = z.infer<typeof launchProjectStatusSchema>;
export type LaunchWorkflowPlan = z.infer<typeof launchWorkflowPlanSchema>;
export type MarketResearch = z.infer<typeof marketResearchSchema>;
export type IdeaAnalysis = z.infer<typeof ideaAnalysisSchema>;
export type LaunchDecisions = z.infer<typeof launchDecisionsSchema>;
export type EvidenceKind = z.infer<typeof evidenceKindSchema>;
export type ResearchResult = z.infer<typeof researchResultSchema>;
export type WebsiteArtifact = z.infer<typeof websiteArtifactSchema>;
export type WebsiteFile = z.infer<typeof websiteFileSchema>;
export type WebsiteValidation = z.infer<typeof websiteValidationSchema>;
export type WorkflowStep = z.infer<typeof workflowStepSchema>;
export type XanoProvisioning = z.infer<typeof xanoProvisioningSchema>;

export function calculateProjectProgress(tasks: AgentTask[]): number {
  if (tasks.length === 0) {
    return 0;
  }

  const completeTasks = tasks.filter((task) => task.status === "complete").length;
  return Math.round((completeTasks / tasks.length) * 100);
}

/**
 * The canonical launch pipeline.
 *
 * This is the single source of truth for which steps exist, who owns them, and what they
 * depend on. The Orchestrator builds its plan from this, the initial task list is derived
 * from it, and the executor dispatches against it. Before this existed there were three
 * hardcoded copies that had already drifted apart: the dashboard showed steps that never
 * ran, and the executor ran steps the dashboard never showed.
 */
export interface LaunchStepDefinition {
  id: string;
  agent: AgentRole;
  title: string;
  dependsOn: string[];
  /**
   * A critical step stops the launch when it fails, because everything after it depends on
   * its output. A non-critical step records the failure and the launch continues degraded,
   * which is what keeps one flaky sponsor API from killing an entire run.
   */
  critical: boolean;
}

export const LAUNCH_STEP_CATALOGUE: readonly LaunchStepDefinition[] = [
  {
    id: "orchestrator-plan",
    agent: "orchestrator",
    title: "Create launch plan",
    dependsOn: [],
    critical: true
  },
  {
    id: "market-research",
    agent: "market_brand",
    title: "Research market and create brand",
    dependsOn: ["orchestrator-plan"],
    critical: false
  },
  {
    id: "domain-research",
    agent: "domain",
    title: "Find available domains",
    dependsOn: ["market-research"],
    critical: false
  },
  {
    id: "website-foundation",
    agent: "website",
    title: "Generate product frontend",
    dependsOn: ["market-research"],
    critical: true
  },
  {
    id: "backend-foundation",
    agent: "backend",
    title: "Design product backend",
    dependsOn: ["website-foundation"],
    critical: true
  },
  {
    id: "xano-provisioning",
    agent: "agentlatch",
    title: "Approve and provision backend",
    dependsOn: ["backend-foundation"],
    critical: true
  },
  {
    id: "deployment-system",
    agent: "deployment",
    title: "Deploy generated product",
    dependsOn: ["website-foundation", "xano-provisioning"],
    critical: false
  },
  {
    id: "document-foundation",
    agent: "document",
    title: "Prepare founder documents",
    dependsOn: ["market-research"],
    critical: false
  },
  {
    id: "esign-preparation",
    agent: "document",
    title: "Prepare signature package for a human",
    dependsOn: ["document-foundation"],
    critical: false
  }
] as const;

export function findLaunchStep(id: string): LaunchStepDefinition | undefined {
  return LAUNCH_STEP_CATALOGUE.find((step) => step.id === id);
}

export function createInitialAgentTasks(now: string): AgentTask[] {
  return LAUNCH_STEP_CATALOGUE.map((step, index) => ({
    id: step.id,
    agent: step.agent,
    title: step.title,
    // The plan itself is produced during project creation, so it is already running.
    status: index === 0 ? ("running" as const) : ("waiting" as const),
    updatedAt: now
  }));
}

export function tasksFromWorkflowPlan(plan: LaunchWorkflowPlan, now: string): AgentTask[] {
  return plan.steps.map((step) => ({
    id: step.id,
    agent: step.agent,
    title: step.title,
    ...(step.rationale ? { rationale: step.rationale } : {}),
    status: step.status,
    updatedAt: now
  }));
}
