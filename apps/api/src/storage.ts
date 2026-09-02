import { randomUUID } from "node:crypto";
import {
  calculateProjectProgress,
  createInitialAgentTasks,
  launchProjectSchema,
  tasksFromWorkflowPlan,
  backendArtifactSchema,
  documentArtifactSchema,
  foxitESignPackageSchema,
  deploymentRecordSchema,
  type BackendArtifact,
  type CreateLaunchProjectInput,
  type DeploymentRecord,
  type DocumentArtifact,
  type FoxitESignPackage,
  type DomainResearch,
  type LaunchProject,
  type LaunchWorkflowPlan,
  type MarketResearch,
  type WebsiteArtifact
} from "@launchforge/shared";
import type { LaunchForgeDatabase } from "./db.js";

export interface ProjectRepository {
  list(ownerId?: string): Promise<LaunchProject[]>;
  findById(id: string): Promise<LaunchProject | undefined>;
  findOwnerId(id: string): Promise<string | undefined>;
  create(input: CreateLaunchProjectInput, ownerId?: string): Promise<LaunchProject>;
  applyWorkflowPlan(projectId: string, plan: LaunchWorkflowPlan): Promise<LaunchProject>;
  saveMarketResearch(projectId: string, research: MarketResearch): Promise<LaunchProject>;
  saveDomainResearch(projectId: string, research: DomainResearch): Promise<LaunchProject>;
  saveWebsiteArtifact(projectId: string, artifact: WebsiteArtifact): Promise<LaunchProject>;
  saveBackendArtifact(projectId: string, artifact: BackendArtifact): Promise<LaunchProject>;
  saveDeploymentRecord(projectId: string, deployment: DeploymentRecord): Promise<LaunchProject>;
  saveDocumentArtifact(projectId: string, artifact: DocumentArtifact): Promise<LaunchProject>;
  saveFoxitESignPackage(projectId: string, esignPackage: FoxitESignPackage): Promise<LaunchProject>;
  markApprovalPending(projectId: string): Promise<LaunchProject>;
  markApprovalResolved(projectId: string, approved: boolean): Promise<LaunchProject>;
}

export class ProjectNotFoundError extends Error {
  constructor(projectId: string) {
    super(`Project not found: ${projectId}`);
  }
}

/**
 * Projects are stored as one validated JSON document per row, with the columns we query
 * (owner, status, timestamps) promoted alongside it. Every mutation runs inside a
 * transaction, so a read-modify-write cannot interleave with another request.
 */
export class SqliteProjectRepository implements ProjectRepository {
  constructor(private readonly db: LaunchForgeDatabase) {}

  async list(ownerId?: string): Promise<LaunchProject[]> {
    const rows = ownerId
      ? this.db
          .prepare("SELECT data FROM projects WHERE owner_id = ? ORDER BY created_at DESC")
          .all(ownerId)
      : this.db.prepare("SELECT data FROM projects ORDER BY created_at DESC").all();

    return (rows as { data: string }[]).map((row) => launchProjectSchema.parse(JSON.parse(row.data)));
  }

  async findById(id: string): Promise<LaunchProject | undefined> {
    const row = this.db.prepare("SELECT data FROM projects WHERE id = ?").get(id) as
      | { data: string }
      | undefined;

    return row ? launchProjectSchema.parse(JSON.parse(row.data)) : undefined;
  }

  async findOwnerId(id: string): Promise<string | undefined> {
    const row = this.db.prepare("SELECT owner_id FROM projects WHERE id = ?").get(id) as
      | { owner_id: string | null }
      | undefined;

    return row?.owner_id ?? undefined;
  }

  /**
   * Applies a pure transform to one project inside a transaction. The row is re-read
   * under the transaction, so concurrent callers serialize instead of overwriting.
   */
  private mutate(projectId: string, transform: (project: LaunchProject) => LaunchProject): LaunchProject {
    const run = this.db.transaction((id: string) => {
      const row = this.db.prepare("SELECT data FROM projects WHERE id = ?").get(id) as
        | { data: string }
        | undefined;

      if (!row) {
        throw new ProjectNotFoundError(id);
      }

      const updated = launchProjectSchema.parse(transform(launchProjectSchema.parse(JSON.parse(row.data))));

      this.db
        .prepare("UPDATE projects SET status = ?, updated_at = ?, data = ? WHERE id = ?")
        .run(updated.status, updated.updatedAt, JSON.stringify(updated), id);

      return updated;
    });

    return run(projectId);
  }

  async create(input: CreateLaunchProjectInput, ownerId?: string): Promise<LaunchProject> {
    const now = new Date().toISOString();
    const tasks = createInitialAgentTasks(now);
    const project: LaunchProject = {
      id: randomUUID(),
      idea: input.idea,
      name: deriveWorkingName(input.idea),
      status: "planning",
      progress: calculateProjectProgress(tasks),
      tasks,
      createdAt: now,
      updatedAt: now
    };

    this.db
      .prepare("INSERT INTO projects (id, owner_id, status, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?, ?)")
      .run(project.id, ownerId ?? null, project.status, project.createdAt, project.updatedAt, JSON.stringify(project));

    return project;
  }

  async applyWorkflowPlan(projectId: string, plan: LaunchWorkflowPlan): Promise<LaunchProject> {
    return this.mutate(projectId, (project) => {
      const now = new Date().toISOString();

      const tasks = tasksFromWorkflowPlan(plan, now);
      const updatedProject: LaunchProject = {
        ...project,
        status: "active",
        progress: calculateProjectProgress(tasks),
        tasks,
        updatedAt: now
      };

      return updatedProject;
    });
  }

  async saveMarketResearch(projectId: string, research: MarketResearch): Promise<LaunchProject> {
    return this.mutate(projectId, (project) => {
      const now = new Date().toISOString();
      const tasks = project.tasks.map((task) =>
        task.id === "market-research"
          ? { ...task, status: "complete" as const, updatedAt: now }
          : task
      );
      const updatedProject: LaunchProject = {
        ...project,
        status: "active",
        progress: calculateProjectProgress(tasks),
        tasks,
        marketResearch: research,
        updatedAt: now
      };

      return updatedProject;
    });
  }

  async saveDomainResearch(projectId: string, research: DomainResearch): Promise<LaunchProject> {
    return this.mutate(projectId, (project) => {
      const now = new Date().toISOString();
      const tasks = project.tasks.map((task) =>
        task.id === "domain-research" ? { ...task, status: "complete" as const, updatedAt: now } : task
      );
      const updatedProject: LaunchProject = {
        ...project,
        status: "active",
        progress: calculateProjectProgress(tasks),
        tasks,
        domainResearch: research,
        updatedAt: now
      };

      return updatedProject;
    });
  }

  async saveWebsiteArtifact(projectId: string, artifact: WebsiteArtifact): Promise<LaunchProject> {
    return this.mutate(projectId, (project) => {
      const now = new Date().toISOString();
      const tasks = project.tasks.map((task) =>
        task.id === "website-foundation" ? { ...task, status: "complete" as const, updatedAt: now } : task
      );
      const updatedProject: LaunchProject = {
        ...project,
        status: "active",
        progress: calculateProjectProgress(tasks),
        tasks,
        websiteArtifact: artifact,
        updatedAt: now
      };

      return updatedProject;
    });
  }

  async saveBackendArtifact(projectId: string, artifact: BackendArtifact): Promise<LaunchProject> {
    return this.mutate(projectId, (project) => {
      const now = new Date().toISOString();
      const tasks = project.tasks.map((task) =>
        task.id === "backend-foundation"
          ? { ...task, status: artifact.mode === "provisioned" ? ("complete" as const) : ("running" as const), updatedAt: now }
          : task
      );
      const updatedProject: LaunchProject = {
        ...project,
        status: "active",
        progress: calculateProjectProgress(tasks),
        tasks,
        backendArtifact: backendArtifactSchema.parse({
          ...artifact,
          updatedAt: now
        }),
        updatedAt: now
      };

      return updatedProject;
    });
  }

  async saveDeploymentRecord(projectId: string, deployment: DeploymentRecord): Promise<LaunchProject> {
    return this.mutate(projectId, (project) => {
      const now = new Date().toISOString();
      const parsedDeployment = deploymentRecordSchema.parse({
        ...deployment,
        updatedAt: now
      });
      const tasks = project.tasks.map((task) =>
        task.id === "deployment-system"
          ? { ...task, status: parsedDeployment.status === "healthy" ? ("complete" as const) : ("failed" as const), updatedAt: now }
          : task
      );
      const updatedProject: LaunchProject = {
        ...project,
        status: parsedDeployment.status === "healthy" ? "active" : "failed",
        progress: calculateProjectProgress(tasks),
        tasks,
        deploymentRecord: parsedDeployment,
        updatedAt: now
      };

      return updatedProject;
    });
  }

  async saveDocumentArtifact(projectId: string, artifact: DocumentArtifact): Promise<LaunchProject> {
    return this.mutate(projectId, (project) => {
      const now = new Date().toISOString();
      const parsedArtifact = documentArtifactSchema.parse({
        ...artifact,
        updatedAt: now
      });
      const tasks = project.tasks.map((task) =>
        task.id === "document-foundation"
          ? { ...task, status: parsedArtifact.status === "generated" ? ("complete" as const) : ("running" as const), updatedAt: now }
          : task
      );
      const updatedProject: LaunchProject = {
        ...project,
        status: "active",
        progress: calculateProjectProgress(tasks),
        tasks,
        documentArtifact: parsedArtifact,
        updatedAt: now
      };

      return updatedProject;
    });
  }

  async saveFoxitESignPackage(projectId: string, esignPackage: FoxitESignPackage): Promise<LaunchProject> {
    return this.mutate(projectId, (project) => {
      const now = new Date().toISOString();
      const parsedPackage = foxitESignPackageSchema.parse({
        ...esignPackage,
        updatedAt: now
      });
      // Preparing the package completes the agent's part. The signature itself is
      // human-only, so the step is complete once it is waiting on a person.
      const tasks = project.tasks.map((task) =>
        task.id === "esign-preparation" ? { ...task, status: "complete" as const, updatedAt: now } : task
      );
      const updatedProject: LaunchProject = {
        ...project,
        progress: calculateProjectProgress(tasks),
        tasks,
        foxitESignPackage: parsedPackage,
        updatedAt: now
      };

      return updatedProject;
    });
  }

  async markApprovalPending(projectId: string): Promise<LaunchProject> {
    return this.updateApprovalTask(projectId, "waiting_for_approval", "running");
  }

  async markApprovalResolved(projectId: string, approved: boolean): Promise<LaunchProject> {
    return this.updateApprovalTask(projectId, approved ? "active" : "failed", approved ? "complete" : "failed");
  }

  private async updateApprovalTask(
    projectId: string,
    status: LaunchProject["status"],
    taskStatus: "running" | "complete" | "failed"
  ): Promise<LaunchProject> {
    return this.mutate(projectId, (project) => {
      const now = new Date().toISOString();
      const tasks = project.tasks.map((task) =>
        task.id === "xano-provisioning" ? { ...task, status: taskStatus, updatedAt: now } : task
      );
      const updatedProject: LaunchProject = {
        ...project,
        status,
        progress: calculateProjectProgress(tasks),
        tasks,
        updatedAt: now
      };

      return updatedProject;
    });
  }
}

function deriveWorkingName(idea: string): string {
  const words = idea
    .replace(/[^a-zA-Z0-9 ]/g, " ")
    .split(/\s+/)
    .filter((word) => word.length > 2)
    .slice(0, 3);

  if (words.length === 0) {
    return "Untitled Launch";
  }

  return words.map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1).toLowerCase()}`).join(" ");
}
