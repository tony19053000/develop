import type { SerpApiClient } from "@launchforge/integrations";
import { describe, expect, it, vi } from "vitest";
import { buildResearchQueries, createMarketBrandAgent } from "./marketBrand.js";

describe("Market & Brand Agent", () => {
  it("builds distinct SerpApi queries from the startup idea", () => {
    const queries = buildResearchQueries("Launch an AI interview-preparation platform for university students.");

    expect(queries).toHaveLength(3);
    expect(queries[0]).toContain("competitors");
    expect(queries[1]).toContain("market trends");
    expect(queries[2]).toContain("Interview");
  });

  it("creates evidence-backed market research from SerpApi results", async () => {
    const fakeSerpApi: SerpApiClient = {
      async search(input) {
        return [
          {
            title: `${input.query} result`,
            link: "https://example.com",
            snippet: "Evidence snippet.",
            source: "SerpApi"
          }
        ];
      }
    };

    const agent = createMarketBrandAgent(fakeSerpApi);
    const research = await agent.research({
      projectId: "project-1",
      idea: "Launch an AI interview-preparation platform for university students."
    });

    expect(research.competitors).toHaveLength(1);
    expect(research.brand.targetUsers).toContain("University students");
    expect(research.evidenceSummary).toContain("competitor");
  });
});


describe("Market & Brand agent with a reasoning provider", () => {
  const evidence = [
    { title: "InterviewAI", link: "https://interviewai.example", snippet: "AI mock interviews" }
  ];

  const serpApi = {
    search: async () => evidence
  };

  it("uses model-produced brand direction grounded in the search evidence", async () => {
    const generate = vi.fn(async () => ({
      value: {
        name: "PrepOrbit",
        tagline: "Practice interviews with feedback that lands.",
        description: "An interview practice tool for university students preparing for first roles.",
        targetUsers: ["University students", "Career services teams"],
        positioning: "Unlike InterviewAI, feedback is tied to the specific role the student is applying for."
      },
      source: "model" as const,
      model: "gemini-2.5-flash"
    }));

    const agent = createMarketBrandAgent(serpApi as never, {
      kind: "gemini",
      model: "gemini-2.5-flash",
      generate
    } as never);

    const research = await agent.research({
      projectId: "project-1",
      idea: "Launch an AI interview-preparation platform for university students."
    });

    expect(research.brand.name).toBe("PrepOrbit");
    expect(research.brand.positioning).toContain("InterviewAI");

    // The real SerpApi evidence must reach the prompt, not just the query string.
    const prompt = generate.mock.calls[0]?.[0]?.prompt as string;
    expect(prompt).toContain("InterviewAI");
    expect(prompt).toContain("interview-preparation platform");
  });

  it("falls back to deterministic branding when the model is unavailable", async () => {
    const agent = createMarketBrandAgent(serpApi as never);

    const research = await agent.research({
      projectId: "project-1",
      idea: "Launch an AI interview-preparation platform for university students."
    });

    // Deterministic branding still produces a usable, schema-valid direction.
    expect(research.brand.name).toBeTruthy();
    expect(research.brand.targetUsers.length).toBeGreaterThan(0);
    expect(research.competitors).toHaveLength(1);
  });
});
