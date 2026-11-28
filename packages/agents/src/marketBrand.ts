import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { SerpApiClient } from "@launchforge/integrations";
import {
  marketResearchSchema,
  type IdeaAnalysis,
  type LaunchDecisions,
  type MarketResearch,
  type ResearchResult
} from "@launchforge/shared";
import { DeterministicLlmProvider, type LlmProvider } from "./llm.js";

export interface MarketBrandAgent {
  research(input: { projectId: string; idea: string }): Promise<MarketResearch>;
}

/* ------------------------------------------------------------------ stage 1: understand */

const ideaAnalysisSchema = z.object({
  category: z.string().min(3).max(80).describe("The product category, e.g. 'hotel booking website builder'."),
  problem: z.string().min(20).max(300).describe("The problem this solves, for whom."),
  targetUsers: z.array(z.string().min(3).max(60)).min(2).max(5),
  likelyCompetitors: z
    .array(z.string().min(2).max(40))
    .min(2)
    .max(6)
    .describe("Names of products that probably already do this. Real product names only."),
  searchQueries: z
    .array(z.string().min(8).max(90))
    .length(4)
    .describe(
      "Four web searches that would find real competing products, their positioning, their pricing pages, and name collisions. Write them as a person would type them, not as a sentence."
    )
});

const ANALYSIS_SYSTEM_PROMPT = [
  "You are the Market & Brand agent inside LaunchForge, preparing to research a market.",
  "Before searching, work out what the idea actually is: its category, the problem it solves,",
  "who it is for, and which real products already compete.",
  "Then write four search queries that would surface real products, not blog posts. Query the",
  "category and the competitors, never the user's raw sentence. Avoid words like 'startup' or",
  "'I want to make', which return tutorials and forum threads instead of products."
].join(" ");

/* -------------------------------------------------------------------- stage 3: extract */

const evidenceClassificationSchema = z.object({
  results: z.array(
    z.object({
      index: z.number().int().min(1).describe("The numbered result being classified."),
      kind: z
        .enum(["product", "article", "noise"])
        .describe("product = a real product or company site. article = a guide, blog post, or forum thread.")
    })
  ),
  patterns: z.array(z.string().min(15).max(300)).min(1).max(3).describe("What the results have in common."),
  gaps: z.array(z.string().min(15).max(300)).min(1).max(3).describe("What no result appears to serve well."),
  unknowns: z
    .array(z.string().min(10).max(240))
    .max(4)
    .describe("What these results do not establish, such as pricing, if no pricing was visible.")
});

const EXTRACTION_SYSTEM_PROMPT = [
  "You classify web search results for a market research agent.",
  "A result is a 'product' only if it is the site of a real product or company that a customer",
  "could use. A '10-step guide', a listicle, a forum thread, or a news article is an 'article',",
  "no matter how relevant it seems. Anything unrelated is 'noise'.",
  "Then state the patterns across the results and the gaps nothing appears to serve.",
  "List as unknowns anything these snippets do not actually establish. Search snippets rarely",
  "contain real prices, so if you did not see a price, say pricing is unknown."
].join(" ");

/* --------------------------------------------------------------------- stage 4: decide */

const launchDecisionSchema = z.object({
  brand: z.object({
    name: z.string().min(2).max(40).describe("A distinctive one-or-two-word product name."),
    tagline: z.string().min(8).max(90).describe("One plain sentence."),
    description: z.string().min(30).max(600).describe("What it does and for whom. Two sentences at most."),
    targetUsers: z.array(z.string().min(3).max(60)).min(2).max(4),
    positioning: z
      .string()
      .min(30)
      .max(600)
      .describe("How this differs from the named competing products. Two or three sentences.")
  }),
  decisions: z.object({
    niche: z.object({
      value: z.string().min(15).max(400),
      sources: z.array(z.string()).max(4).default([])
    }),
    differentiation: z.object({
      value: z.string().min(15).max(400),
      sources: z.array(z.string()).max(4).default([])
    }),
    mustHaveFeatures: z
      .array(
        z.object({
          value: z.string().min(5).max(200),
          sources: z.array(z.string()).max(4).default([])
        })
      )
      .min(2)
      .max(6),
    pricingDirection: z.object({
      value: z.string().min(5).max(400),
      basis: z
        .enum(["evidence", "inference", "unknown"])
        .describe("'evidence' only if an actual price appeared in the results. Otherwise 'inference' or 'unknown'."),
      sources: z.array(z.string()).max(4).default([])
    }),
    namesToAvoid: z.array(z.string().min(2).max(40)).max(6).describe("Names already in use by the products found."),
    nameCandidates: z
      .array(z.string().min(2).max(40))
      .min(3)
      .max(6)
      .describe("Alternative names worth checking, including the chosen one first.")
  })
});

const DECISION_SYSTEM_PROMPT = [
  "You are the Market & Brand agent inside LaunchForge, turning research into launch decisions.",
  "Ground every decision in the evidence you were given, and cite the URLs that support it.",
  "Only claim pricing as 'evidence' if an actual price appears in the evidence; otherwise mark",
  "it 'inference' or 'unknown'. Never invent a price and present it as fact.",
  "Do not choose a name that collides with a product found in the research, and list those",
  "names under namesToAvoid. Give several name candidates, because the first choice may not",
  "have a domain available.",
  "Plain language. No buzzwords, no 'seamless', no 'revolutionary', no em dashes."
].join(" ");

/* ---------------------------------------------------------------------------- the agent */

export function createMarketBrandAgent(
  serpApi: SerpApiClient,
  llm: LlmProvider = new DeterministicLlmProvider()
): MarketBrandAgent {
  return {
    async research(input) {
      // Stage 1. Understand the idea well enough to search for the right thing. Searching
      // the user's raw sentence returns tutorials and forum threads, not products.
      const analysis = await llm.generate({
        task: "market-brand.analyze-idea",
        system: ANALYSIS_SYSTEM_PROMPT,
        prompt: `Startup idea: ${input.idea}\n\nAnalyse it and write the search queries.`,
        schema: ideaAnalysisSchema,
        fallback: () => deterministicAnalysis(input.idea)
      });

      // Stage 2. Search the live web using those queries.
      const queries = analysis.value.searchQueries;
      const searches = await Promise.all(queries.map((query) => serpApi.search({ query, limit: 6 })));
      // Capped: the classification response carries one entry per result, and an
      // uncapped list truncates the model's output mid-JSON.
      const allResults = dedupeByLink(searches.flat()).slice(0, 18);

      // Stage 3. Classify what came back. Only real products may be called competitors.
      const extraction = await llm.generate({
        task: "market-brand.classify-evidence",
        system: EXTRACTION_SYSTEM_PROMPT,
        prompt: [
          `Category: ${analysis.value.category}`,
          `Problem: ${analysis.value.problem}`,
          "",
          "Search results:",
          ...allResults.map((result, index) => `${index + 1}. ${result.title}\n   ${result.snippet}\n   ${result.link}`)
        ].join("\n"),
        schema: evidenceClassificationSchema,
        maxTokens: 6000,
        fallback: () => deterministicClassification(allResults)
      });

      const kindByIndex = new Map(extraction.value.results.map((entry) => [entry.index, entry.kind]));
      const classified: ResearchResult[] = allResults.map((result, index) => ({
        ...result,
        kind: kindByIndex.get(index + 1) ?? "article"
      }));
      const competitors = classified.filter((result) => result.kind === "product");
      const articles = classified.filter((result) => result.kind === "article");

      // Stage 4-6. Decide, cite, and state what is unknown.
      const decided = await llm.generate({
        task: "market-brand.launch-decisions",
        system: DECISION_SYSTEM_PROMPT,
        prompt: buildDecisionPrompt(input.idea, analysis.value, competitors, articles, extraction.value),
        schema: launchDecisionSchema,
        fallback: () => deterministicDecisions(input.idea, analysis.value, competitors)
      });

      // A citation is only worth anything if it points at a result we actually retrieved.
      // The model sometimes cites a bare hostname or a product name; those are resolved
      // against the real links where possible and dropped otherwise, so a sloppy citation
      // degrades the claim rather than failing the whole research.
      const decisions = resolveCitations(decided.value.decisions, classified);

      return marketResearchSchema.parse({
        id: randomUUID(),
        projectId: input.projectId,
        idea: input.idea,
        queries,
        // Only real products. Tutorials and forum threads are kept as market signals, where
        // they belong, instead of being labelled competitors.
        competitors,
        marketSignals: articles,
        namingConflicts: competitors.filter((result) =>
          decisions.namesToAvoid.some((name) =>
            result.title.toLowerCase().includes(name.toLowerCase())
          )
        ),
        brand: decided.value.brand,
        decisions,
        ideaAnalysis: {
          category: analysis.value.category,
          problem: analysis.value.problem,
          targetUsers: analysis.value.targetUsers,
          likelyCompetitors: analysis.value.likelyCompetitors
        },
        unknowns: extraction.value.unknowns,
        evidenceSummary: summarizeEvidence(competitors, extraction.value),
        generatedAt: new Date().toISOString()
      });
    }
  };
}

export function buildDecisionPrompt(
  idea: string,
  analysis: z.infer<typeof ideaAnalysisSchema>,
  competitors: ResearchResult[],
  articles: ResearchResult[],
  extraction: z.infer<typeof evidenceClassificationSchema>
): string {
  return [
    `Startup idea: ${idea}`,
    `Category: ${analysis.category}`,
    `Problem: ${analysis.problem}`,
    "",
    "Real competing products found:",
    formatEvidence(competitors),
    "",
    "Market commentary (articles and discussions, not competitors):",
    formatEvidence(articles.slice(0, 5)),
    "",
    `Patterns: ${extraction.patterns.join(" ")}`,
    `Gaps: ${extraction.gaps.join(" ")}`,
    `Not established by this research: ${extraction.unknowns.join(" ") || "nothing noted"}`,
    "",
    "Produce the brand and the launch decisions, citing the URLs above that support each one."
  ].join("\n");
}

/** Kept for callers that only need the query shape, and used by the deterministic fallback. */
export function buildResearchQueries(idea: string): string[] {
  return deterministicAnalysis(idea).searchQueries;
}

function summarizeEvidence(
  competitors: ResearchResult[],
  extraction: z.infer<typeof evidenceClassificationSchema>
): string {
  return [
    `${competitors.length} real competing products identified${
      competitors.length > 0 ? `: ${competitors.map((result) => hostOf(result.link)).join(", ")}.` : "."
    }`,
    `Patterns: ${extraction.patterns.join(" ")}`,
    `Gaps: ${extraction.gaps.join(" ")}`,
    extraction.unknowns.length > 0 ? `Not established: ${extraction.unknowns.join(" ")}` : ""
  ]
    .filter(Boolean)
    .join(" ");
}

function formatEvidence(results: ResearchResult[]): string {
  if (results.length === 0) {
    return "  (none found)";
  }

  return results
    .slice(0, 8)
    .map((result, index) => `  ${index + 1}. ${result.title} - ${result.snippet || "no summary"} (${result.link})`)
    .join("\n");
}

/**
 * Maps every cited source onto a link we actually retrieved.
 *
 * Accepts an exact link, or a bare hostname such as "webnode.com" that matches one.
 * Anything else is dropped: an unverifiable citation is worse than no citation, because
 * these claims travel into founder documents.
 */
type DecisionsInput = {
  niche: { value: string; sources?: string[] | undefined };
  differentiation: { value: string; sources?: string[] | undefined };
  mustHaveFeatures: { value: string; sources?: string[] | undefined }[];
  pricingDirection: { value: string; basis: "evidence" | "inference" | "unknown"; sources?: string[] | undefined };
  namesToAvoid: string[];
  nameCandidates: string[];
};

export function resolveCitations(decisions: DecisionsInput, results: ResearchResult[]): LaunchDecisions {
  const byHost = new Map<string, string>();

  for (const result of results) {
    byHost.set(hostOf(result.link), result.link);
    byHost.set(result.link, result.link);
  }

  const resolve = (sources: string[] | undefined): string[] => {
    const mapped = (sources ?? [])
      .map((source) => byHost.get(source) ?? byHost.get(hostOf(source)) ?? undefined)
      .filter((link): link is string => Boolean(link));

    return [...new Set(mapped)];
  };

  return {
    ...decisions,
    niche: { ...decisions.niche, sources: resolve(decisions.niche.sources) },
    differentiation: { ...decisions.differentiation, sources: resolve(decisions.differentiation.sources) },
    mustHaveFeatures: decisions.mustHaveFeatures.map((feature) => ({
      ...feature,
      sources: resolve(feature.sources)
    })),
    pricingDirection: { ...decisions.pricingDirection, sources: resolve(decisions.pricingDirection.sources) }
  };
}

function dedupeByLink(results: ResearchResult[]): ResearchResult[] {
  const seen = new Set<string>();

  return results.filter((result) => {
    if (seen.has(result.link)) {
      return false;
    }

    seen.add(result.link);
    return true;
  });
}

function hostOf(link: string): string {
  try {
    return new URL(link.includes("://") ? link : `https://${link}`).hostname.replace(/^www\./, "");
  } catch {
    return link;
  }
}

/* ------------------------------------------------------------- deterministic fallbacks */

/**
 * Every fallback below satisfies the schema it is validated against. A fallback that can
 * fail its own schema is not a safety net, and that mistake has been made twice here.
 */
export function deterministicAnalysis(idea: string): z.infer<typeof ideaAnalysisSchema> {
  const subject = extractSubject(idea);

  return {
    category: `${subject} product`,
    problem: `People looking for ${subject} need a working option they can adopt quickly and trust.`,
    targetUsers: inferTargetUsers(idea),
    likelyCompetitors: ["Wix", "Squarespace"],
    searchQueries: [
      `best ${subject} software`,
      `${subject} platform comparison`,
      `${subject} tools pricing`,
      `${subject} companies list`
    ]
  };
}

function deterministicClassification(results: ResearchResult[]): z.infer<typeof evidenceClassificationSchema> {
  return {
    results: results.map((_result, index) => ({ index: index + 1, kind: "article" as const })),
    patterns: ["Results were not classified because no reasoning model was available."],
    gaps: ["Gaps could not be identified without a reasoning model."],
    unknowns: ["Competitor products, pricing, and features were not established."]
  };
}

function deterministicDecisions(
  idea: string,
  analysis: IdeaAnalysis,
  competitors: ResearchResult[]
): z.infer<typeof launchDecisionSchema> {
  const seed = extractBrandSeed(idea);
  const name = `${seed}Forge`;

  return {
    brand: {
      name,
      tagline: `Launch ${seed.toLowerCase()} faster.`,
      description: `${name} is an early product for ${analysis.category}. ${analysis.problem}`,
      targetUsers: analysis.targetUsers.slice(0, 4),
      positioning:
        competitors.length > 0
          ? `Differentiated by focus and speed of setup compared with ${competitors
              .slice(0, 2)
              .map((result) => hostOf(result.link))
              .join(" and ")}.`
          : "Positioning has not been established, because no competing products were identified."
    },
    decisions: {
      niche: { value: `${analysis.category} for ${analysis.targetUsers[0] ?? "early adopters"}.`, sources: [] },
      differentiation: {
        value: "Differentiation has not been established without a reasoning model.",
        sources: []
      },
      mustHaveFeatures: [
        { value: "A public page that explains the product.", sources: [] },
        { value: "A way for interested users to leave their email.", sources: [] }
      ],
      pricingDirection: {
        value: "No pricing direction was established.",
        basis: "unknown" as const,
        sources: []
      },
      namesToAvoid: [],
      nameCandidates: [name, `${seed}HQ`, `${seed}Labs`]
    }
  };
}

function inferTargetUsers(idea: string): string[] {
  const lowerIdea = idea.toLowerCase();

  if (lowerIdea.includes("student") || lowerIdea.includes("university")) {
    return ["University students", "Career services teams", "Early-career candidates"];
  }

  if (lowerIdea.includes("hotel") || lowerIdea.includes("travel")) {
    return ["Independent hotel owners", "Small hospitality operators", "Guests booking directly"];
  }

  if (lowerIdea.includes("freelancer")) {
    return ["Freelancers", "Independent consultants", "Small business owners"];
  }

  if (lowerIdea.includes("law") || lowerIdea.includes("legal")) {
    return ["Small law firms", "Legal operators", "Founders handling contracts"];
  }

  return ["Startup founders", "Operators", "Early adopters"];
}

/** The meaningful noun in the idea, ignoring the filler a person writes around it. */
function extractSubject(idea: string): string {
  const ignored = new Set([
    "want", "make", "build", "create", "launch", "with", "that", "this", "the", "and", "for",
    "platform", "startup", "product", "website", "site", "app", "using", "based", "into", "from"
  ]);
  const words = idea
    .replace(/[^a-zA-Z0-9 ]/g, " ")
    .split(/\s+/)
    .filter((word) => word.length > 2 && !ignored.has(word.toLowerCase()));

  return (words.slice(0, 3).join(" ") || "new").toLowerCase();
}

function extractBrandSeed(idea: string): string {
  const ignoredWords = new Set([
    "want", "make", "build", "create", "launch", "with", "that", "the", "and", "for",
    "platform", "startup", "product", "website", "site", "app"
  ]);
  const word =
    idea
      .replace(/[^a-zA-Z0-9 ]/g, " ")
      .split(/\s+/)
      .find((candidate) => candidate.length > 3 && !ignoredWords.has(candidate.toLowerCase())) ?? "Launch";

  return `${word.charAt(0).toUpperCase()}${word.slice(1).toLowerCase()}`;
}
