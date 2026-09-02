import { randomUUID } from "node:crypto";
import { z } from "zod";
import { DeterministicLlmProvider, type LlmProvider } from "./llm.js";
import type { NameComClient } from "@launchforge/integrations";
import { domainResearchSchema, type DomainCandidate, type DomainResearch, type MarketResearch } from "@launchforge/shared";

export interface DomainAgentInput {
  projectId: string;
  idea: string;
  marketResearch?: MarketResearch;
}

export interface DomainAgent {
  research(input: DomainAgentInput): Promise<DomainResearch>;
}

const domainIdeasSchema = z.object({
  labels: z
    .array(
      z
        .string()
        .min(3)
        .max(24)
        .describe("A domain label without a dot or TLD, lowercase letters and digits only.")
    )
    .min(4)
    .max(8)
});

const DOMAIN_SYSTEM_PROMPT = [
  "You are the Domain agent inside LaunchForge. You propose domain name labels for a new",
  "product, which are then checked for real availability.",
  "Return the label only: no dot, no TLD, no hyphens, no spaces. Lowercase letters and",
  "digits only.",
  "Favour names that are short, easy to say aloud, and easy to spell after hearing once.",
  "Include the brand name itself, then genuine alternatives - a related word, a compound,",
  "a coined word. Do not just append 'app', 'hq', 'ai', or 'labs' to the brand name; those",
  "variants are already generated without you."
].join(" ");

export function createDomainAgent(
  nameCom: NameComClient,
  llm: LlmProvider = new DeterministicLlmProvider()
): DomainAgent {
  return {
    async research(input) {
      const brandName = input.marketResearch?.brand.name ?? deriveBrandSeed(input.idea);

      // The model proposes names; availability and ranking stay deterministic, because
      // those are facts from name.com and arithmetic over them.
      const ideas = await llm.generate({
        task: "domain.candidate-labels",
        system: DOMAIN_SYSTEM_PROMPT,
        prompt: [
          `Brand name: ${brandName}`,
          `Product: ${input.idea}`,
          `Positioning: ${input.marketResearch?.brand.positioning ?? "Not established."}`,
          "",
          "Propose domain labels for this product."
        ].join("\n"),
        schema: domainIdeasSchema,
        // The fallback must satisfy the schema it is validated against, or the safety net
        // becomes the failure. These are the mechanical variants, which are always valid.
        fallback: () => ({ labels: mechanicalLabels(brandName, input.idea) })
      });

      const checkedDomains = buildDomainCandidates(brandName, input.idea, ideas.value.labels);
      const availability = await nameCom.checkAvailability({ domainNames: checkedDomains });
      const candidates = availability.map((candidate) => scoreDomain(candidate, brandName));
      const sortedCandidates = [...candidates].sort((left, right) => right.score - left.score);
      const recommendedDomain = sortedCandidates.find((candidate) => candidate.purchasable);

      return domainResearchSchema.parse({
        id: randomUUID(),
        projectId: input.projectId,
        brandName,
        checkedDomains,
        candidates: sortedCandidates,
        recommendedDomain,
        generatedAt: new Date().toISOString()
      });
    }
  };
}

/** Deterministic label variants, used as the fallback and as the floor of every search. */
export function mechanicalLabels(brandName: string, idea: string): string[] {
  const seed = normalizeDomainLabel(brandName) || normalizeDomainLabel(deriveBrandSeed(idea)) || "launch";

  return [seed, `${seed}app`, `${seed}hq`, `${seed}ai`];
}

/**
 * Builds the list of domains to check.
 *
 * Model-proposed labels come first so the best names are checked and ranked ahead of the
 * mechanical variants, which stay as a floor: if the model proposes nothing usable, this
 * still returns a full candidate set.
 */
export function buildDomainCandidates(brandName: string, idea: string, proposedLabels: string[] = []): string[] {
  const seed = normalizeDomainLabel(brandName) || normalizeDomainLabel(deriveBrandSeed(idea)) || "launch";
  const ideaSeed = normalizeDomainLabel(deriveBrandSeed(idea));
  const modelLabels = proposedLabels.map(normalizeDomainLabel).filter((label) => label.length >= 3);
  const baseLabels = Array.from(
    new Set([
      seed,
      ...modelLabels,
      `${seed}app`,
      `${seed}hq`,
      `${seed}ai`,
      `${seed}labs`,
      ideaSeed && ideaSeed !== seed ? ideaSeed : ""
    ])
  ).filter(Boolean);
  const tlds = ["com", "io", "ai", "app"];

  return baseLabels.flatMap((label) => tlds.map((tld) => `${label}.${tld}`)).slice(0, 24);
}

function scoreDomain(
  candidate: Omit<DomainCandidate, "score" | "recommendation">,
  brandName: string
): DomainCandidate {
  const normalizedBrand = normalizeDomainLabel(brandName);
  let score = 0;

  if (candidate.purchasable) {
    score += 45;
  }

  if (candidate.purchaseType === "registration") {
    score += 20;
  }

  if (!candidate.premium) {
    score += 15;
  }

  if (candidate.tld === "com") {
    score += 10;
  } else if (candidate.tld === "io" || candidate.tld === "ai" || candidate.tld === "app") {
    score += 6;
  }

  if (candidate.sld === normalizedBrand) {
    score += 10;
  } else if (candidate.sld.startsWith(normalizedBrand)) {
    score += 6;
  }

  if (candidate.purchasePrice !== null && candidate.purchasePrice <= 25) {
    score += 5;
  }

  return {
    ...candidate,
    score: Math.min(score, 100),
    recommendation: describeRecommendation(candidate)
  };
}

function describeRecommendation(candidate: Omit<DomainCandidate, "score" | "recommendation">): string {
  if (!candidate.purchasable) {
    return candidate.reason || "Unavailable for registration.";
  }

  if (candidate.premium) {
    return "Available, but premium pricing needs approval before registration.";
  }

  if (candidate.purchaseType !== "registration") {
    return "Available through a non-standard purchase type; re-check before any protected action.";
  }

  return "Available for standard registration.";
}

function deriveBrandSeed(idea: string): string {
  const ignoredWords = new Set(["launch", "with", "that", "for", "the", "and", "platform", "startup", "product"]);
  const word =
    idea
      .replace(/[^a-zA-Z0-9 ]/g, " ")
      .split(/\s+/)
      .find((candidate) => candidate.length > 3 && !ignoredWords.has(candidate.toLowerCase())) ?? "launch";

  return word;
}

function normalizeDomainLabel(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
}
