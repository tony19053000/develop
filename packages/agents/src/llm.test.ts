import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createLlmProvider,
  DeterministicLlmProvider,
  GeminiLlmProvider,
  toGeminiSchema
} from "./llm.js";

const schema = z.object({
  name: z.string().min(2),
  score: z.number().int()
});

const fallback = () => ({ name: "Fallback", score: 0 });

function request(overrides: Partial<Parameters<DeterministicLlmProvider["generate"]>[0]> = {}) {
  return {
    task: "test.task",
    system: "You are a test.",
    prompt: "Produce a value.",
    schema,
    fallback,
    ...overrides
  };
}

describe("LLM provider", () => {
  it("uses deterministic generation when no API key is configured", async () => {
    const provider = createLlmProvider({});

    expect(provider.kind).toBe("deterministic");

    const result = await provider.generate(request());

    expect(result.source).toBe("fallback");
    expect(result.value).toEqual({ name: "Fallback", score: 0 });
  });

  it("selects Gemini when an API key is configured", () => {
    const provider = createLlmProvider({ apiKey: "test-key", model: "gemini-2.5-flash" });

    expect(provider.kind).toBe("gemini");
    expect(provider.model).toBe("gemini-2.5-flash");
  });

  it("returns schema-valid model output", async () => {
    const generateContent = vi.fn(async () => ({ text: JSON.stringify({ name: "Modelled", score: 7 }) }));
    const provider = new GeminiLlmProvider({
      apiKey: "test-key",
      client: { generateContent } as never
    });

    const result = await provider.generate(request());

    expect(result.source).toBe("model");
    expect(result.value).toEqual({ name: "Modelled", score: 7 });

    // The request must ask for JSON constrained by the caller's schema.
    const params = generateContent.mock.calls[0]?.[0] as { config: Record<string, unknown> };
    expect(params.config.responseMimeType).toBe("application/json");
    expect(params.config.responseSchema).toMatchObject({ type: "object" });
  });

  it("falls back rather than accepting output that fails the schema", async () => {
    const provider = new GeminiLlmProvider({
      apiKey: "test-key",
      logger: { warn: vi.fn() },
      client: { generateContent: async () => ({ text: JSON.stringify({ name: "x", score: "not-a-number" }) }) } as never
    });

    const result = await provider.generate(request());

    expect(result.source).toBe("fallback");
    expect(result.value).toEqual({ name: "Fallback", score: 0 });
    expect(result.reason).toBeTruthy();
  });

  it("falls back rather than failing when the model call throws", async () => {
    const warn = vi.fn();
    const provider = new GeminiLlmProvider({
      apiKey: "test-key",
      logger: { warn },
      client: {
        generateContent: async () => {
          throw new Error("429 rate limit exceeded");
        }
      } as never
    });

    const result = await provider.generate(request());

    expect(result.source).toBe("fallback");
    expect(result.reason).toContain("rate limit");
    expect(warn).toHaveBeenCalledOnce();
  });

  it("falls back when the model returns no content", async () => {
    const provider = new GeminiLlmProvider({
      apiKey: "test-key",
      client: { generateContent: async () => ({ text: undefined }) } as never
    });

    expect((await provider.generate(request())).source).toBe("fallback");
  });

  it("never puts the API key into a request payload", async () => {
    const generateContent = vi.fn(async () => ({ text: JSON.stringify({ name: "Modelled", score: 1 }) }));
    const provider = new GeminiLlmProvider({
      apiKey: "super-secret-key",
      client: { generateContent } as never
    });

    await provider.generate(request());

    expect(JSON.stringify(generateContent.mock.calls)).not.toContain("super-secret-key");
  });

  it("strips schema keywords the Gemini API rejects", () => {
    const converted = toGeminiSchema(schema);

    expect(JSON.stringify(converted)).not.toContain("$schema");
    expect(JSON.stringify(converted)).not.toContain("additionalProperties");
    expect(converted).toMatchObject({ type: "object" });
  });
});

describe("Every agent's fallback satisfies its own schema", () => {
  // This invariant has now been violated twice: once in the website agent (found in a live
  // run) and once in the domain agent (found by tests). The fallback is the safety net for
  // model failure, so if it can fail validation there is no net. Running every agent
  // through the deterministic provider exercises exactly that path.
  const serpApi = {
    search: async () => [{ title: "Rival", link: "https://rival.example", snippet: "A rival product" }]
  };
  const nameCom = {
    checkAvailability: async (input: { domainNames: string[] }) =>
      input.domainNames.map((domainName) => ({
        domainName,
        sld: domainName.split(".")[0] ?? "example",
        tld: domainName.split(".").pop() ?? "com",
        purchasable: true,
        premium: false,
        purchaseType: "registration" as const,
        purchasePrice: 12.99,
        renewalPrice: 14.99,
        reason: ""
      })),
    registerDomain: async () => ({ domainName: "example.com" }),
    listDnsRecords: async () => [],
    createDnsRecord: async () => ({
      id: 1,
      domainName: "example.com",
      host: "",
      fqdn: "example.com.",
      type: "A",
      answer: "203.0.113.1",
      ttl: 300
    })
  };
  const idea = "Launch an AI study-planning assistant for medical students.";

  it("market & brand", async () => {
    const { createMarketBrandAgent } = await import("./marketBrand.js");
    await expect(
      createMarketBrandAgent(serpApi as never).research({ projectId: "p1", idea })
    ).resolves.toBeTruthy();
  });

  it("domain", async () => {
    const { createDomainAgent } = await import("./domain.js");
    await expect(createDomainAgent(nameCom as never).research({ projectId: "p1", idea })).resolves.toBeTruthy();
  });

  it("website", async () => {
    const { createWebsiteProductAgent } = await import("./websiteProduct.js");
    await expect(createWebsiteProductAgent().generate({ projectId: "p1", idea })).resolves.toBeTruthy();
  });

  it("backend", async () => {
    const { createBackendAgent } = await import("./backend.js");
    await expect(createBackendAgent().plan({ projectId: "p1", idea })).resolves.toBeTruthy();
  });

  it("document", async () => {
    const { createDocumentAgent } = await import("./document.js");
    await expect(createDocumentAgent().prepare({ projectId: "p1", idea })).resolves.toBeTruthy();
  });
});
