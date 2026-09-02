import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { SerpApiClient } from "@launchforge/integrations";
import { marketResearchSchema, type MarketResearch, type ResearchResult } from "@launchforge/shared";
import { DeterministicLlmProvider, type LlmProvider } from "./llm.js";

export interface MarketBrandAgent {
  research(input: { projectId: string; idea: string }): Promise<MarketResearch>;
}

const brandDirectionSchema = z.object({
  name: z.string().min(2).max(40).describe("A distinctive one-or-two-word product name."),
  tagline: z.string().min(8).max(90).describe("One sentence, plain language, no buzzwords."),
  description: z
    .string()
    .min(30)
    .max(600)
    .describe("What the product does and for whom. Two sentences at most."),
  targetUsers: z.array(z.string().min(3).max(60)).min(2).max(4),
  positioning: z
    .string()
    .min(30)
    .max(600)
    .describe(
      "How this differs from the named competitors, citing what the research showed. Two to three sentences, at most 600 characters."
    )
});

const BRAND_SYSTEM_PROMPT = [
  "You are the Market & Brand agent inside LaunchForge, an autonomous startup-launching platform.",
  "You are given real web search evidence about a market. Ground every claim in that evidence.",
  "Choose a product name that does not collide with the naming conflicts you are shown.",
  "Write plainly. No buzzwords, no 'revolutionary', no 'seamless', no em dashes.",
  "Positioning must name a real differentiator against the competitors listed, not a generic claim.",
  "Respect every length limit in the schema: the tagline is one short sentence, and the",
  "description and positioning are at most two or three sentences each."
].join(" ");

export function createMarketBrandAgent(
  serpApi: SerpApiClient,
  llm: LlmProvider = new DeterministicLlmProvider()
): MarketBrandAgent {
  return {
    async research(input) {
      const queries = buildResearchQueries(input.idea);
      const [competitors, marketSignals, namingConflicts] = await Promise.all([
        serpApi.search({ query: queries[0], limit: 6 }),
        serpApi.search({ query: queries[1], limit: 6 }),
        serpApi.search({ query: queries[2], limit: 6 })
      ]);

      // The model reasons over the real SerpApi evidence. If it is unavailable or returns
      // something that fails the schema, the deterministic direction is used instead, and
      // the launch continues.
      const brand = await llm.generate({
        task: "market-brand.brand-direction",
        system: BRAND_SYSTEM_PROMPT,
        prompt: buildBrandPrompt(input.idea, competitors, marketSignals, namingConflicts),
        schema: brandDirectionSchema,
        fallback: () => createBrandDirection(input.idea, competitors, namingConflicts)
      });

      return marketResearchSchema.parse({
        id: randomUUID(),
        projectId: input.projectId,
        idea: input.idea,
        queries,
        competitors,
        marketSignals,
        namingConflicts,
        brand: brand.value,
        evidenceSummary: summarizeEvidence(competitors, marketSignals, namingConflicts),
        generatedAt: new Date().toISOString()
      });
    }
  };
}

export function buildBrandPrompt(
  idea: string,
  competitors: ResearchResult[],
  marketSignals: ResearchResult[],
  namingConflicts: ResearchResult[]
): string {
  return [
    `Startup idea: ${idea}`,
    "",
    "Competitors and adjacent products found on the web:",
    formatEvidence(competitors),
    "",
    "Market signals:",
    formatEvidence(marketSignals),
    "",
    "Existing products using similar names (avoid colliding with these):",
    formatEvidence(namingConflicts),
    "",
    "Produce the brand direction for this startup."
  ].join("\n");
}

function formatEvidence(results: ResearchResult[]): string {
  if (results.length === 0) {
    return "  (no results)";
  }

  return results
    .slice(0, 6)
    .map((result, index) => `  ${index + 1}. ${result.title} - ${result.snippet ?? "no summary"} (${result.link})`)
    .join("\n");
}

export function buildResearchQueries(idea: string): [string, string, string] {
  return [
    `${idea} competitors startup`,
    `${idea} market trends target users`,
    `${extractBrandSeed(idea)} startup name app`
  ];
}

function createBrandDirection(
  idea: string,
  competitors: ResearchResult[],
  namingConflicts: ResearchResult[]
): MarketResearch["brand"] {
  const seed = extractBrandSeed(idea);
  const suffix = namingConflicts.length > 3 ? "Pilot" : "Forge";
  const name = `${seed}${suffix}`;

  return {
    name,
    tagline: `Launch ${seed.toLowerCase()} faster with AI.`,
    description: `An AI-assisted product concept for ${idea.toLowerCase()}`,
    targetUsers: inferTargetUsers(idea),
    positioning:
      competitors.length > 0
        ? `Differentiate from ${competitors[0]?.title ?? "existing competitors"} with faster launch execution and stronger founder workflow automation.`
        : "Position around fast AI-assisted launch execution with clear human approval boundaries."
  };
}

function summarizeEvidence(
  competitors: ResearchResult[],
  marketSignals: ResearchResult[],
  namingConflicts: ResearchResult[]
): string {
  return [
    `Found ${competitors.length} competitor or adjacent product results.`,
    `Found ${marketSignals.length} market signal results.`,
    `Found ${namingConflicts.length} naming conflict results.`
  ].join(" ");
}

function inferTargetUsers(idea: string): string[] {
  const lowerIdea = idea.toLowerCase();

  if (lowerIdea.includes("student") || lowerIdea.includes("university")) {
    return ["University students", "Career services teams", "Early-career candidates"];
  }

  if (lowerIdea.includes("freelancer")) {
    return ["Freelancers", "Independent consultants", "Small business owners"];
  }

  if (lowerIdea.includes("law") || lowerIdea.includes("legal")) {
    return ["Small law firms", "Legal operators", "Founders handling contracts"];
  }

  return ["Startup founders", "Operators", "Early adopters"];
}

function extractBrandSeed(idea: string): string {
  const ignoredWords = new Set(["launch", "with", "that", "for", "the", "and", "platform", "startup", "product"]);
  const word =
    idea
      .replace(/[^a-zA-Z0-9 ]/g, " ")
      .split(/\s+/)
      .find((candidate) => candidate.length > 3 && !ignoredWords.has(candidate.toLowerCase())) ?? "Launch";

  return `${word.charAt(0).toUpperCase()}${word.slice(1).toLowerCase()}`;
}

