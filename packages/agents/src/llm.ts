import { GoogleGenAI, type GenerateContentParameters, type GenerateContentResponse } from "@google/genai";
import { zodToJsonSchema } from "zod-to-json-schema";
import type { z } from "zod";

/**
 * The reasoning surface every LaunchForge agent uses.
 *
 * Agents never construct an SDK client themselves and never see an API key. They ask this
 * interface for a value shaped by a Zod schema, and the provider is responsible for
 * producing something that satisfies it. That indirection is what keeps the deterministic
 * offline provider and the live model interchangeable, and it is why swapping models never
 * reaches into AgentLatch, the sponsor adapters, or the workflow state.
 */
export interface LlmProvider {
  readonly kind: "gemini" | "deterministic";
  readonly model: string;

  /**
   * Produces a value validated against `schema`.
   *
   * `fallback` is required, not optional: every caller must be able to proceed when the
   * model is unavailable, rate limited, or returns something that fails validation. An
   * agent that cannot degrade is an agent that can strand a launch mid-flight.
   */
  generate<T>(request: LlmRequest<T>): Promise<LlmResult<T>>;
}

export interface LlmRequest<T> {
  /** Short label used in logs and audit metadata, e.g. "market-brand.positioning". */
  task: string;
  system: string;
  prompt: string;
  schema: z.ZodType<T>;
  fallback: () => T;
  maxTokens?: number;
}

export interface LlmResult<T> {
  value: T;
  /** How the value was produced, so the UI and audit log can be honest about it. */
  source: "model" | "fallback";
  model: string;
  reason?: string;
}

export class DeterministicLlmProvider implements LlmProvider {
  readonly kind = "deterministic" as const;
  readonly model = "deterministic-local";

  async generate<T>(request: LlmRequest<T>): Promise<LlmResult<T>> {
    return {
      value: request.schema.parse(request.fallback()),
      source: "fallback",
      model: this.model,
      reason: "No model provider is configured; using deterministic generation."
    };
  }
}

export interface GeminiModelClient {
  generateContent(params: GenerateContentParameters): Promise<GenerateContentResponse>;
}

export interface GeminiLlmOptions {
  apiKey: string;
  model?: string;
  maxTokens?: number;
  client?: GeminiModelClient;
  logger?: Pick<Console, "warn">;
}

/**
 * Gemini-backed provider.
 *
 * Every call is made in JSON mode against a schema derived from the caller's Zod type, and
 * the response is parsed back through that same Zod type. A response that does not
 * validate is discarded rather than coerced, so no unvalidated model output ever reaches
 * an artifact, a sponsor payload, or an AgentLatch action request.
 */
export class GeminiLlmProvider implements LlmProvider {
  readonly kind = "gemini" as const;
  readonly model: string;

  private readonly models: GeminiModelClient;
  private readonly maxTokens: number;
  private readonly logger: Pick<Console, "warn">;

  constructor(options: GeminiLlmOptions) {
    this.model = options.model ?? "gemini-2.5-flash";
    this.maxTokens = options.maxTokens ?? 4096;
    this.models = options.client ?? new GoogleGenAI({ apiKey: options.apiKey }).models;
    this.logger = options.logger ?? console;
  }

  async generate<T>(request: LlmRequest<T>): Promise<LlmResult<T>> {
    try {
      const response = await this.models.generateContent({
        model: this.model,
        contents: request.prompt,
        config: {
          systemInstruction: request.system,
          responseMimeType: "application/json",
          responseSchema: toGeminiSchema(request.schema),
          maxOutputTokens: request.maxTokens ?? this.maxTokens,
          temperature: 0.4
        }
      });

      const text = response.text;

      if (!text) {
        return this.fallbackResult(request, "The model returned no content.");
      }

      // Parsed and validated, never trusted as-is.
      return {
        value: request.schema.parse(JSON.parse(text)),
        source: "model",
        model: this.model
      };
    } catch (error) {
      // A model outage, a rate limit, a safety block, or a schema mismatch must never fail
      // a launch. Degrade to deterministic generation and say so.
      const reason = error instanceof Error ? error.message : "Unknown model failure.";
      this.logger.warn(`[llm] ${request.task} fell back to deterministic generation: ${reason}`);
      return this.fallbackResult(request, reason);
    }
  }

  private fallbackResult<T>(request: LlmRequest<T>, reason: string): LlmResult<T> {
    return {
      value: request.schema.parse(request.fallback()),
      source: "fallback",
      model: this.model,
      reason
    };
  }
}

/**
 * Converts a Zod schema into the JSON Schema subset Gemini's structured output accepts.
 * `$schema`, `$ref`, and `additionalProperties` are rejected by the API, so they are
 * stripped rather than sent.
 */
export function toGeminiSchema(schema: z.ZodType<unknown>): Record<string, unknown> {
  return stripUnsupported(
    zodToJsonSchema(schema, { $refStrategy: "none", target: "openApi3" }) as Record<string, unknown>
  );
}

function stripUnsupported(value: unknown): Record<string, unknown> {
  if (Array.isArray(value)) {
    return value.map(stripUnsupported) as unknown as Record<string, unknown>;
  }

  if (typeof value !== "object" || value === null) {
    return value as Record<string, unknown>;
  }

  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "$schema" && key !== "additionalProperties" && key !== "definitions")
      .map(([key, nested]) => [key, stripUnsupported(nested)])
  );
}

/**
 * Chooses a provider from configuration. Without an API key the deterministic provider is
 * used, which is what keeps tests hermetic and the app runnable offline.
 */
export function createLlmProvider(
  config: { apiKey?: string | undefined; model?: string | undefined },
  logger: Pick<Console, "warn"> = console
): LlmProvider {
  if (!config.apiKey) {
    return new DeterministicLlmProvider();
  }

  return new GeminiLlmProvider({
    apiKey: config.apiKey,
    ...(config.model ? { model: config.model } : {}),
    logger
  });
}
