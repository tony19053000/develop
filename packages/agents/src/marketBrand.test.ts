import type { SerpApiClient } from "@launchforge/integrations";
import { describe, expect, it, vi } from "vitest";
import { buildResearchQueries, createMarketBrandAgent, deterministicAnalysis } from "./marketBrand.js";
import type { LlmProvider } from "./llm.js";

const HOTEL_IDEA = "I want to make a hotel website";

/** Search results mixing one real product with the tutorials and forum threads search returns. */
const MIXED_RESULTS = [
  {
    title: "Webnode - Website builder",
    link: "https://webnode.com",
    snippet: "Build a website for your business.",
    source: "SerpApi"
  },
  {
    title: "How to Build a Hotel Website in 2026 (10-Step Guide)",
    link: "https://blog.example.com/hotel-guide",
    snippet: "A step by step guide.",
    source: "SerpApi"
  },
  {
    title: "I'm building a website for a hotel, should I use...",
    link: "https://forum.example.com/thread/123",
    snippet: "Forum discussion.",
    source: "SerpApi"
  }
];

function serpApiReturning(results: typeof MIXED_RESULTS): SerpApiClient {
  return { async search() { return results; } };
}

/** A stub reasoning provider that answers each pipeline stage by name. */
function stubLlm(overrides: Record<string, unknown> = {}): LlmProvider {
  return {
    kind: "gemini",
    model: "stub",
    generate: vi.fn(async (request: { task: string }) => {
      const value = overrides[request.task] ?? defaultsFor(request.task);
      return { value, source: "model" as const, model: "stub" };
    })
  } as unknown as LlmProvider;
}

function defaultsFor(task: string): unknown {
  if (task === "market-brand.analyze-idea") {
    return {
      category: "hotel booking website builder",
      problem: "Independent hotels rely on booking portals and lose margin to commission.",
      targetUsers: ["Independent hotel owners", "Boutique hotels"],
      likelyCompetitors: ["Webnode", "Wix"],
      searchQueries: [
        "hotel website builder direct booking",
        "hotel booking engine comparison",
        "hotel website builder pricing",
        "hotel website platforms list"
      ]
    };
  }

  if (task === "market-brand.classify-evidence") {
    return {
      // Classification is index-based: the model numbers the results rather than
      // transcribing long URLs back, which cost output tokens and risked mismatches.
      results: [
        { index: 1, kind: "product" },
        { index: 2, kind: "article" },
        { index: 3, kind: "article" }
      ],
      patterns: ["Most results are guides rather than hotel-specific products."],
      gaps: ["No product focuses on direct booking for independent hotels."],
      unknowns: ["No pricing appeared in any result."]
    };
  }

  return {
    brand: {
      name: "InnSite",
      tagline: "Take direct bookings without the commission.",
      description: "InnSite builds booking-ready websites for independent hotels and small operators.",
      targetUsers: ["Independent hotel owners", "Boutique hotels"],
      positioning: "Unlike Webnode, which is a generic builder, InnSite ships a booking engine by default."
    },
    decisions: {
      niche: { value: "Independent hotels taking direct bookings.", sources: ["https://webnode.com"] },
      differentiation: { value: "A booking engine included by default.", sources: ["https://webnode.com"] },
      mustHaveFeatures: [
        { value: "Room availability calendar", sources: ["https://webnode.com"] },
        { value: "Direct booking checkout", sources: [] }
      ],
      pricingDirection: { value: "No price was visible in the results.", basis: "unknown", sources: [] },
      namesToAvoid: ["Webnode"],
      nameCandidates: ["InnSite", "DirectStay", "StayForge"]
    }
  };
}

describe("Market & Brand agent - stage 1, understanding the idea", () => {
  it("searches the category rather than the user's raw sentence", async () => {
    const llm = stubLlm();
    const research = await createMarketBrandAgent(serpApiReturning(MIXED_RESULTS), llm).research({
      projectId: "p1",
      idea: HOTEL_IDEA
    });

    // The old agent concatenated the raw sentence onto a suffix and searched
    // "I want to make a hotel website competitors startup", which returns tutorials.
    for (const query of research.queries) {
      expect(query).not.toContain("I want to make");
      expect(query).not.toContain("startup");
    }

    expect(research.queries).toContain("hotel website builder direct booking");
    expect(research.ideaAnalysis?.category).toBe("hotel booking website builder");
    expect(research.ideaAnalysis?.likelyCompetitors).toContain("Webnode");
  });

  it("never derives a query from a filler word in the idea", () => {
    // The old brand seed took the first word over three letters, so this idea produced
    // the query "Want startup name app".
    for (const query of buildResearchQueries(HOTEL_IDEA)) {
      expect(query.toLowerCase()).not.toContain("want");
    }
  });
});

describe("Market & Brand agent - stage 3, extracting evidence", () => {
  it("keeps guides and forum threads out of the competitor list", async () => {
    const research = await createMarketBrandAgent(serpApiReturning(MIXED_RESULTS), stubLlm()).research({
      projectId: "p1",
      idea: HOTEL_IDEA
    });

    expect(research.competitors.map((result) => result.link)).toEqual(["https://webnode.com"]);
    expect(research.competitors.every((result) => result.kind === "product")).toBe(true);

    // The articles are not discarded; they are recorded as what they are.
    expect(research.marketSignals.map((result) => result.link)).toEqual([
      "https://blog.example.com/hotel-guide",
      "https://forum.example.com/thread/123"
    ]);
  });

  it("summarizes patterns and gaps instead of counting results", async () => {
    const research = await createMarketBrandAgent(serpApiReturning(MIXED_RESULTS), stubLlm()).research({
      projectId: "p1",
      idea: HOTEL_IDEA
    });

    // The old summary was three array lengths.
    expect(research.evidenceSummary).not.toMatch(/^Found \d+ competitor/);
    expect(research.evidenceSummary).toContain("guides rather than hotel-specific products");
    expect(research.evidenceSummary).toContain("direct booking");
  });

  it("deduplicates results returned by more than one query", async () => {
    const research = await createMarketBrandAgent(serpApiReturning(MIXED_RESULTS), stubLlm()).research({
      projectId: "p1",
      idea: HOTEL_IDEA
    });

    const links = [...research.competitors, ...research.marketSignals].map((result) => result.link);

    expect(new Set(links).size).toBe(links.length);
  });
});

describe("Market & Brand agent - stages 4 to 6, decisions, citations, unknowns", () => {
  it("produces launch decisions carrying the sources that support them", async () => {
    const research = await createMarketBrandAgent(serpApiReturning(MIXED_RESULTS), stubLlm()).research({
      projectId: "p1",
      idea: HOTEL_IDEA
    });

    expect(research.decisions?.niche.sources).toContain("https://webnode.com");
    expect(research.decisions?.differentiation.value).toContain("booking engine");
    expect(research.decisions?.mustHaveFeatures.length).toBeGreaterThanOrEqual(2);
  });

  it("refuses to present pricing as evidence when no price was found", async () => {
    const research = await createMarketBrandAgent(serpApiReturning(MIXED_RESULTS), stubLlm()).research({
      projectId: "p1",
      idea: HOTEL_IDEA
    });

    // Search snippets rarely contain prices. Claiming one as evidence would put an invented
    // number into founder documents downstream.
    expect(research.decisions?.pricingDirection.basis).toBe("unknown");
    expect(research.unknowns.join(" ")).toContain("pricing");
  });

  it("offers several name candidates and avoids names already in use", async () => {
    const research = await createMarketBrandAgent(serpApiReturning(MIXED_RESULTS), stubLlm()).research({
      projectId: "p1",
      idea: HOTEL_IDEA
    });

    // One name is a downstream failure: if its domain is taken, the Domain agent has
    // nothing else to check.
    expect(research.decisions?.nameCandidates.length).toBeGreaterThanOrEqual(3);
    expect(research.decisions?.namesToAvoid).toContain("Webnode");
    expect(research.decisions?.nameCandidates).not.toContain("Webnode");
  });
});

describe("Market & Brand agent - degraded operation", () => {
  it("still produces schema-valid research with no reasoning model", async () => {
    const research = await createMarketBrandAgent(serpApiReturning(MIXED_RESULTS)).research({
      projectId: "p1",
      idea: HOTEL_IDEA
    });

    expect(research.brand.name).toBeTruthy();
    expect(research.queries.length).toBeGreaterThan(0);
    expect(research.decisions?.nameCandidates.length).toBeGreaterThanOrEqual(3);

    // Without a model nothing can be classified, so it says so rather than guessing.
    expect(research.decisions?.pricingDirection.basis).toBe("unknown");
    expect(research.unknowns.join(" ")).toContain("not established");
  });

  it("builds fallback queries from the subject, not from filler words", () => {
    const analysis = deterministicAnalysis(HOTEL_IDEA);

    expect(analysis.searchQueries.every((query) => query.includes("hotel"))).toBe(true);
  });
});

describe("Market & Brand agent - citation integrity", () => {
  it("drops a cited source that was never retrieved, and keeps the claim", async () => {
    const research = await createMarketBrandAgent(
      serpApiReturning(MIXED_RESULTS),
      stubLlm({
        "market-brand.launch-decisions": {
          ...(defaultsForTest() as Record<string, unknown>),
          decisions: {
            niche: { value: "Independent hotels taking direct bookings.", sources: ["https://never-seen.example"] },
            differentiation: { value: "A booking engine included by default.", sources: ["webnode.com"] },
            mustHaveFeatures: [
              { value: "Room availability calendar", sources: ["https://webnode.com"] },
              { value: "Direct booking checkout", sources: ["not a url at all"] }
            ],
            pricingDirection: { value: "No price was visible.", basis: "unknown", sources: [] },
            namesToAvoid: ["Webnode"],
            nameCandidates: ["InnSite", "DirectStay", "StayForge"]
          }
        }
      })
    ).research({ projectId: "p1", idea: HOTEL_IDEA });

    // A URL we never retrieved cannot support a claim, so it is dropped.
    expect(research.decisions?.niche.sources).toEqual([]);
    expect(research.decisions?.niche.value).toContain("Independent hotels");

    // A bare hostname is resolved to the link it refers to.
    expect(research.decisions?.differentiation.sources).toEqual(["https://webnode.com"]);

    // Anything unparseable is dropped rather than failing the whole research.
    expect(research.decisions?.mustHaveFeatures[1]?.sources).toEqual([]);
  });
});

function defaultsForTest() {
  return {
    brand: {
      name: "InnSite",
      tagline: "Take direct bookings without the commission.",
      description: "InnSite builds booking-ready websites for independent hotels and small operators.",
      targetUsers: ["Independent hotel owners", "Boutique hotels"],
      positioning: "Unlike Webnode, which is a generic builder, InnSite ships a booking engine by default."
    }
  };
}
