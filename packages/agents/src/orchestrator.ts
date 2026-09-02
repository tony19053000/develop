import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import {
  launchWorkflowPlanSchema,
  type AgentRole,
  type LaunchWorkflowPlan,
  type WorkflowStep
} from "@launchforge/shared";
import { z } from "zod";
import type { AgentModelConfig } from "./modelConfig.js";
import { DeterministicLlmProvider, type LlmProvider } from "./llm.js";

const planLaunchInputSchema = z.object({
  projectId: z.string().min(1),
  idea: z.string().min(10)
});

const OrchestratorState = Annotation.Root({
  projectId: Annotation<string>(),
  idea: Annotation<string>(),
  modelProvider: Annotation<string>(),
  model: Annotation<string>(),
  plan: Annotation<LaunchWorkflowPlan | undefined>()
});

type OrchestratorStateValue = typeof OrchestratorState.State;
type OrchestratorGraphBuilder = ReturnType<typeof createGraphBuilder>;

export interface OrchestratorRuntime {
  graph: ReturnType<OrchestratorGraphBuilder["compile"]>;
  planLaunch(input: z.infer<typeof planLaunchInputSchema>): Promise<LaunchWorkflowPlan>;
}

/**
 * What the model is allowed to decide about the plan.
 *
 * It writes the summary and the per-step titles and rationales. It does not decide which
 * steps exist, what they depend on, or which agent owns them: that is control flow, and
 * AgentLatch's premise is that control decisions are not model-driven. A model-authored
 * graph could emit a plan that routes around an approval gate. This one cannot.
 */
const planNarrativeSchema = z.object({
  summary: z.string().min(30).max(400).describe("One or two sentences on what this launch will produce."),
  steps: z
    .array(
      z.object({
        id: z.string().min(3).max(40).describe("Must exactly match one of the step ids given."),
        title: z.string().min(8).max(90).describe("Specific to this idea, not a generic label."),
        rationale: z.string().min(20).max(240).describe("Why this step matters for this launch.")
      })
    )
    .min(1)
    .max(12)
});

const ORCHESTRATOR_SYSTEM_PROMPT = [
  "You are the Orchestrator inside LaunchForge. The launch pipeline is fixed and given to",
  "you; you do not change it, reorder it, add steps, or remove steps.",
  "Your job is to explain it for this specific startup idea: give each step a title and a",
  "one-sentence rationale that a founder reading the dashboard would find informative.",
  "Reuse each step id exactly as given. Be concrete about this idea - never generic filler",
  "like 'research the market'. Plain language, no buzzwords, no em dashes.",
  "Describe each step by what its agent actually does, listed below. Do not reinterpret a",
  "step as something else."
].join(" ");

/**
 * What each agent actually does. Supplied to the model so a step is narrated accurately
 * rather than reimagined: without this, the AgentLatch step gets described as a legal
 * review, which is wrong about the security boundary of a security product.
 */
const AGENT_PURPOSE: Record<AgentRole, string> = {
  orchestrator: "plans the launch and coordinates the other agents",
  market_brand: "runs real web searches for competitors and market signals, then creates the brand",
  domain: "searches real domain availability and recommends one to register",
  agentlatch:
    "the deterministic authorization layer that classifies each requested action as auto-allowed, approval-required, high-risk, human-only, or denied. It is a security gate, not a legal or compliance review",
  website: "generates the product's landing page and validates it",
  backend: "designs and provisions the product's database and API on Xano",
  deployment: "publishes the generated site and runs health checks",
  document: "generates founder documents as PDFs and prepares the signature package"
};

export function createOrchestratorRuntime(
  modelConfig: AgentModelConfig,
  llm: LlmProvider = new DeterministicLlmProvider()
): OrchestratorRuntime {
  const graph = createGraphBuilder(modelConfig, llm).compile();

  return {
    graph,
    async planLaunch(input) {
      const parsed = planLaunchInputSchema.parse(input);
      const result = await graph.invoke({
        projectId: parsed.projectId,
        idea: parsed.idea,
        modelProvider: modelConfig.provider,
        model: modelConfig.model,
        plan: undefined
      });

      return launchWorkflowPlanSchema.parse(result.plan);
    }
  };
}

function createGraphBuilder(modelConfig: AgentModelConfig, llm: LlmProvider) {
  return new StateGraph(OrchestratorState)
    // The skeleton is built by code: the steps, their owners, and their dependencies.
    .addNode("plan_launch", (state: OrchestratorStateValue) => ({
      plan: createDeterministicWorkflowPlan(state.projectId, state.idea, modelConfig)
    }))
    // The model then narrates that skeleton without being able to alter its shape.
    .addNode("explain_plan", async (state: OrchestratorStateValue) => ({
      plan: state.plan ? await narratePlan(state.plan, llm) : state.plan
    }))
    .addEdge(START, "plan_launch")
    .addEdge("plan_launch", "explain_plan")
    .addEdge("explain_plan", END);
}

/**
 * Applies model-written titles and rationales onto an existing plan.
 *
 * Only `summary`, `title`, and `rationale` are taken from the model, and a title is only
 * applied to a step id that already exists. Step identity, ownership, ordering, and
 * dependencies are copied through untouched, so no model output can change what runs.
 */
export async function narratePlan(plan: LaunchWorkflowPlan, llm: LlmProvider): Promise<LaunchWorkflowPlan> {
  const narrative = await llm.generate({
    task: "orchestrator.plan-narrative",
    system: ORCHESTRATOR_SYSTEM_PROMPT,
    prompt: [
      `Startup idea: ${plan.objective}`,
      "",
      "The fixed pipeline for this launch:",
      ...plan.steps.map(
        (step) => `  ${step.id} (${step.agent} agent, which ${AGENT_PURPOSE[step.agent]}): ${step.title}`
      ),
      "",
      "Write the summary, and a title and rationale for each step id above."
    ].join("\n"),
    schema: planNarrativeSchema,
    fallback: () => ({
      summary: plan.summary,
      steps: plan.steps.map((step) => ({
        id: step.id,
        title: step.title,
        rationale: `Handled by the ${step.agent.replace("_", " ")} agent.`
      }))
    })
  });

  const byId = new Map(narrative.value.steps.map((step) => [step.id, step]));

  return launchWorkflowPlanSchema.parse({
    ...plan,
    summary: narrative.value.summary,
    steps: plan.steps.map((step) => {
      const narrated = byId.get(step.id);

      if (!narrated) {
        return step;
      }

      // The AgentLatch step's title is the name of the security boundary and stays fixed.
      // Renaming it is how a security control quietly becomes something else in the UI.
      return step.agent === "agentlatch"
        ? { ...step, rationale: narrated.rationale }
        : { ...step, title: narrated.title, rationale: narrated.rationale };
    })
  });
}

export function createDeterministicWorkflowPlan(
  projectId: string,
  idea: string,
  modelConfig: AgentModelConfig = { provider: "deterministic", model: "deterministic-local" }
): LaunchWorkflowPlan {
  const createdAt = new Date().toISOString();
  const steps: WorkflowStep[] = [
    step("orchestrator-plan", "orchestrator", "Create launch plan", [], "complete"),
    step("market-research", "market_brand", "Research market and competitors", ["orchestrator-plan"], "running"),
    step("brand-positioning", "market_brand", "Create brand positioning", ["market-research"], "waiting"),
    step("domain-research", "domain", "Find available domains", ["brand-positioning"], "waiting"),
    step("approval-boundary", "agentlatch", "Evaluate protected actions", ["domain-research"], "waiting"),
    step("website-foundation", "website", "Generate product frontend", ["brand-positioning"], "waiting"),
    step("backend-foundation", "backend", "Provision backend", ["website-foundation"], "waiting"),
    step("deployment-system", "deployment", "Deploy generated product", ["website-foundation", "backend-foundation"], "waiting"),
    step("document-foundation", "document", "Prepare founder documents", ["brand-positioning"], "waiting")
  ];

  return launchWorkflowPlanSchema.parse({
    projectId,
    objective: idea,
    summary: `LangGraph workflow created for: ${idea} (reasoning provider: ${modelConfig.provider}/${modelConfig.model})`,
    steps,
    createdAt
  });
}

function step(
  id: string,
  agent: AgentRole,
  title: string,
  dependsOn: string[],
  status: WorkflowStep["status"]
): WorkflowStep {
  return {
    id,
    agent,
    title,
    dependsOn,
    status
  };
}
