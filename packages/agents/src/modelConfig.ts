import { z } from "zod";

export const agentModelConfigSchema = z.object({
  /**
   * `gemini` runs the agents against Google's Gemini API; `deterministic` runs the
   * offline generators. The workflow itself is orchestrated by LangGraph in both cases -
   * this setting selects the reasoning provider behind the agents, not the graph runtime.
   */
  provider: z.enum(["gemini", "deterministic"]).default("deterministic"),
  model: z.string().min(1).default("deterministic-local"),
  apiKey: z.string().min(1).optional()
});

export type AgentModelConfig = z.infer<typeof agentModelConfigSchema>;

/**
 * Reads the model configuration from the environment.
 *
 * The provider is inferred from whether a key is present rather than requiring two
 * settings to agree: configure `GEMINI_API_KEY` and the agents reason, omit it and they
 * fall back to deterministic generation. Nothing else in the system changes.
 */
export function loadAgentModelConfig(env: NodeJS.ProcessEnv = process.env): AgentModelConfig {
  const apiKey = env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim() || undefined;
  const configured = env.AGENT_MODEL_PROVIDER?.trim();
  // An unrecognized provider - including "langgraph" from before the reasoning provider
  // and the graph runtime were separated - must not stop the server from booting. Fall
  // back to inference from the key.
  const provider =
    configured && agentModelConfigSchema.shape.provider.safeParse(configured).success
      ? configured
      : apiKey
        ? "gemini"
        : "deterministic";

  return agentModelConfigSchema.parse({
    provider,
    model:
      env.AGENT_MODEL?.trim() ||
      (provider === "gemini" ? "gemini-2.5-flash" : "deterministic-local"),
    ...(apiKey ? { apiKey } : {})
  });
}
