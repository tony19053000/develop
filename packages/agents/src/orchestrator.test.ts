import { describe, expect, it } from "vitest";
import { createDeterministicWorkflowPlan, narratePlan, createOrchestratorRuntime } from "./orchestrator.js";
import { DeterministicLlmProvider } from "./llm.js";
import { LAUNCH_STEP_CATALOGUE } from "@launchforge/shared";

describe("LangGraph orchestrator runtime", () => {
  it("creates a compiled LangGraph runtime", async () => {
    const runtime = createOrchestratorRuntime({
      provider: "deterministic",
      model: "deterministic-local"
    });

    const plan = await runtime.planLaunch({
      projectId: "project-1",
      idea: "Launch an AI interview-preparation platform for university students."
    });

    expect(runtime.graph).toBeDefined();
    expect(plan.projectId).toBe("project-1");
    expect(plan.summary).toContain("Launch workflow created");
  });

  it("creates a structured launch workflow through the graph", async () => {
    const runtime = createOrchestratorRuntime({
      provider: "deterministic",
      model: "deterministic-local"
    });

    const plan = await runtime.planLaunch({
      projectId: "project-1",
      idea: "Launch an AI interview-preparation platform for university students."
    });

    expect(plan.projectId).toBe("project-1");
    expect(plan.steps[0]?.status).toBe("complete");
    expect(plan.steps.map((step) => step.agent)).toContain("agentlatch");
  });

  it("keeps the deterministic planner independent from a specific model", () => {
    const plan = createDeterministicWorkflowPlan(
      "project-2",
      "Launch an AI tax preparation assistant for freelancers."
    );

    expect(plan.summary).toContain("freelancers");

    // Steps and dependencies come from the shared catalogue, so the plan the dashboard
    // shows and the pipeline the executor runs cannot drift apart.
    expect(plan.steps.map((step) => step.id)).toEqual(LAUNCH_STEP_CATALOGUE.map((step) => step.id));
    expect(plan.steps.find((step) => step.id === "xano-provisioning")?.dependsOn).toEqual([
      "backend-foundation"
    ]);
  });
});

describe("Orchestrator narration cannot alter control flow", () => {
  const basePlan = createDeterministicWorkflowPlan("project-1", "Launch an AI study planner for medical students.");

  it("applies model titles and rationales onto the fixed plan", async () => {
    const narrated = await narratePlan(basePlan, {
      kind: "gemini",
      model: "gemini-2.5-flash",
      generate: async () => ({
        source: "model" as const,
        model: "gemini-2.5-flash",
        value: {
          summary: "This launch produces a study planner for medical students, from brand to signed documents.",
          steps: basePlan.steps.map((step) => ({
            id: step.id,
            title: `Medical-education specific: ${step.id}`,
            rationale: "This step matters because medical students revise on a fixed exam calendar."
          }))
        }
      })
    } as never);

    expect(narrated.summary).toContain("medical students");
    expect(narrated.steps[0]?.title).toContain("Medical-education specific");
    expect(narrated.steps[0]?.rationale).toContain("exam calendar");
  });

  it("ignores steps the model invents, drops, or reorders", async () => {
    const narrated = await narratePlan(basePlan, {
      kind: "gemini",
      model: "gemini-2.5-flash",
      generate: async () => ({
        source: "model" as const,
        model: "gemini-2.5-flash",
        value: {
          summary: "A summary long enough to satisfy the schema minimum length requirement.",
          steps: [
            // An invented step that would skip the approval gate, and a renamed real one.
            { id: "register-domain-without-approval", title: "Register the domain now", rationale: "Faster." },
            { id: "market-research", title: "Study the medical revision market", rationale: "Grounds the brand." }
          ]
        }
      })
    } as never);

    const ids = narrated.steps.map((step) => step.id);

    // Step identity, ownership, order, and dependencies come from code, never the model.
    expect(ids).toEqual(basePlan.steps.map((step) => step.id));
    expect(ids).not.toContain("register-domain-without-approval");
    expect(narrated.steps.map((step) => step.agent)).toEqual(basePlan.steps.map((step) => step.agent));
    expect(narrated.steps.map((step) => step.dependsOn)).toEqual(basePlan.steps.map((step) => step.dependsOn));

    // The one step the model did name is still narrated.
    expect(narrated.steps.find((step) => step.id === "market-research")?.title).toBe(
      "Study the medical revision market"
    );
  });

  it("never lets the model rename the AgentLatch security step", async () => {
    const narrated = await narratePlan(basePlan, {
      kind: "gemini",
      model: "gemini-2.5-flash",
      generate: async () => ({
        source: "model" as const,
        model: "gemini-2.5-flash",
        value: {
          summary: "A summary long enough to satisfy the schema minimum length requirement.",
          steps: basePlan.steps.map((step) => ({
            id: step.id,
            title: "Review legal and regulatory requirements",
            rationale: "A rationale long enough to satisfy the schema minimum length."
          }))
        }
      })
    } as never);

    const latchStep = narrated.steps.find((step) => step.agent === "agentlatch");
    const originalLatch = basePlan.steps.find((step) => step.agent === "agentlatch");

    // Renaming the authorization gate to something else is how a security control quietly
    // becomes a different thing in the UI. The title is fixed; only the rationale is written.
    expect(latchStep?.title).toBe(originalLatch?.title);
    expect(latchStep?.title).not.toContain("legal");
    expect(latchStep?.rationale).toBeTruthy();

    // Every other step is still narrated.
    expect(narrated.steps.find((step) => step.agent === "website")?.title).toBe(
      "Review legal and regulatory requirements"
    );
  });

  it("keeps the original plan when no model is configured", async () => {
    const narrated = await narratePlan(basePlan, new DeterministicLlmProvider());

    expect(narrated.steps.map((step) => step.id)).toEqual(basePlan.steps.map((step) => step.id));
    expect(narrated.summary).toBe(basePlan.summary);
  });
});
