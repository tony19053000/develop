import { randomUUID } from "node:crypto";
import { z } from "zod";
import { DeterministicLlmProvider, type LlmProvider } from "./llm.js";
import {
  documentArtifactSchema,
  type BackendArtifact,
  type DeploymentRecord,
  type DocumentArtifact,
  type DomainResearch,
  type GeneratedDocument,
  type MarketResearch,
  type WebsiteArtifact
} from "@launchforge/shared";

export interface DocumentAgentInput {
  projectId: string;
  idea: string;
  marketResearch?: MarketResearch;
  domainResearch?: DomainResearch;
  websiteArtifact?: WebsiteArtifact;
  backendArtifact?: BackendArtifact;
  deploymentRecord?: DeploymentRecord;
}

export interface DocumentAgent {
  prepare(input: DocumentAgentInput): Promise<DocumentArtifact>;
}

const executiveSummarySchema = z.object({
  summary: z
    .string()
    .min(40)
    .max(900)
    .describe("Two or three plain-language paragraphs an investor can read in under a minute.")
});

const DOCUMENT_SYSTEM_PROMPT = [
  "You are the Document agent inside LaunchForge, writing the narrative section of a",
  "founder document. Everything factual - domain, backend state, deployment URL - is filled",
  "in elsewhere and must not be invented here.",
  "Write only what the supplied evidence supports. Never state traction, revenue, funding,",
  "team size, or customer counts, because none of that has been established.",
  "Plain professional prose. No buzzwords, no em dashes."
].join(" ");

export function createDocumentAgent(llm: LlmProvider = new DeterministicLlmProvider()): DocumentAgent {
  return {
    async prepare(input) {
      const now = new Date().toISOString();
      const productName = input.marketResearch?.brand.name ?? input.websiteArtifact?.productName ?? deriveProductName(input.idea);

      // Only the narrative summary is model-written. Every factual field in these documents
      // stays deterministic, because a founder document is the wrong place for a model to
      // improvise a fact.
      const executiveSummary = await llm.generate({
        task: "document.executive-summary",
        system: DOCUMENT_SYSTEM_PROMPT,
        prompt: [
          `Product: ${productName}`,
          `What it is: ${input.idea}`,
          `Positioning: ${input.marketResearch?.brand.positioning ?? "Not yet established."}`,
          `Target users: ${input.marketResearch?.brand.targetUsers?.join(", ") ?? "Not yet established."}`,
          `Market evidence: ${input.marketResearch?.evidenceSummary ?? "No market research has been run yet."}`,
          "",
          "Write the executive summary for this company's investor one-pager."
        ].join("\n"),
        schema: executiveSummarySchema,
        fallback: () => ({
          summary: [
            input.marketResearch?.brand.description ?? input.idea,
            input.marketResearch?.brand.positioning ?? "Positioning has not been established yet.",
            "This summary was assembled from project data without a model, so it states only what the project record already contains."
          ].join(" ")
        })
      });

      const documents = buildFounderDocuments(input, productName, now, executiveSummary.value.summary);
      const validationChecks = [
        {
          name: "Founder launch brief",
          passed: documents.some((document) => document.type === "founder_launch_brief"),
          message: "Prepared a concise operating brief for the launch."
        },
        {
          name: "Investor one-pager",
          passed: documents.some((document) => document.type === "investor_one_pager"),
          message: "Prepared an investor-facing summary document."
        },
        {
          name: "Delivery summary",
          passed: documents.some((document) => document.type === "technical_delivery_summary"),
          message: "Prepared a technical delivery and integration summary."
        },
        {
          name: "Sensitive boundary",
          passed: !documents.some((document) => /api[_ -]?key|client[_ -]?secret|token/i.test(document.markdown)),
          message: "Document content does not include privileged credential labels."
        }
      ];

      return documentArtifactSchema.parse({
        id: randomUUID(),
        projectId: input.projectId,
        productName,
        provider: "foxit",
        status: "prepared",
        documents,
        validation: {
          passed: validationChecks.every((check) => check.passed),
          checks: validationChecks
        },
        generatedAt: now,
        updatedAt: now
      });
    }
  };
}

function buildFounderDocuments(
  input: DocumentAgentInput,
  productName: string,
  now: string,
  executiveSummary: string
): GeneratedDocument[] {
  const tagline = input.marketResearch?.brand.tagline ?? input.websiteArtifact?.tagline ?? "A focused launch built by LaunchForge.";
  const domainName = input.domainResearch?.recommendedDomain?.domainName ?? input.websiteArtifact?.domainName ?? "Domain pending";
  const backendMode = input.backendArtifact?.mode ?? "planned";
  const deploymentUrl = input.deploymentRecord?.url ?? "Deployment pending";

  return [
    {
      id: randomUUID(),
      type: "founder_launch_brief",
      title: `${productName} Founder Launch Brief`,
      fileName: `${toSlug(productName)}-founder-launch-brief.pdf`,
      contentType: "application/pdf",
      markdown: [
        `# ${productName} Founder Launch Brief`,
        "",
        `## Product Direction`,
        input.marketResearch?.brand.description ?? input.idea,
        "",
        `## Positioning`,
        input.marketResearch?.brand.positioning ?? tagline,
        "",
        `## Launch Assets`,
        `- Domain: ${domainName}`,
        `- Website: ${input.websiteArtifact ? "Generated and validated" : "Pending generation"}`,
        `- Backend: ${backendMode}`,
        `- Deployment: ${deploymentUrl}`,
        "",
        `## Evidence`,
        input.marketResearch?.evidenceSummary ?? "Market evidence pending."
      ].join("\n"),
      generatedAt: now
    },
    {
      id: randomUUID(),
      type: "investor_one_pager",
      title: `${productName} Investor One-Pager`,
      fileName: `${toSlug(productName)}-investor-one-pager.pdf`,
      contentType: "application/pdf",
      markdown: [
        `# ${productName} Investor One-Pager`,
        "",
        `## Executive Summary`,
        executiveSummary,
        "",
        `## One-Line Offer`,
        tagline,
        "",
        `## Target Users`,
        (input.marketResearch?.brand.targetUsers ?? ["Early adopters"]).map((target) => `- ${target}`).join("\n"),
        "",
        `## Market Signals`,
        summarizeResults(input.marketResearch?.marketSignals),
        "",
        `## Competitive Context`,
        summarizeResults(input.marketResearch?.competitors)
      ].join("\n"),
      generatedAt: now
    },
    {
      id: randomUUID(),
      type: "technical_delivery_summary",
      title: `${productName} Technical Delivery Summary`,
      fileName: `${toSlug(productName)}-technical-delivery-summary.pdf`,
      contentType: "application/pdf",
      markdown: [
        `# ${productName} Technical Delivery Summary`,
        "",
        `## Frontend`,
        input.websiteArtifact
          ? `${input.websiteArtifact.files.length} generated website files, preview entry ${input.websiteArtifact.previewPath}.`
          : "Website artifact pending.",
        "",
        `## Backend`,
        input.backendArtifact
          ? `${input.backendArtifact.tables.length} Xano tables and ${input.backendArtifact.endpoints.length} endpoints, mode ${input.backendArtifact.mode}.`
          : "Backend artifact pending.",
        "",
        `## Deployment`,
        input.deploymentRecord
          ? `${input.deploymentRecord.environment} deployment is ${input.deploymentRecord.status} at ${input.deploymentRecord.url}.`
          : "Deployment pending.",
        "",
        `## Signature Boundary`,
        "Documents are prepared for founder review. Signature routing is intentionally reserved for the human-only eSign phase."
      ].join("\n"),
      generatedAt: now
    }
  ];
}

function summarizeResults(results: MarketResearch["marketSignals"] | undefined): string {
  if (!results || results.length === 0) {
    return "- Evidence pending.";
  }

  return results
    .slice(0, 3)
    .map((result) => `- ${result.title}: ${result.snippet}`)
    .join("\n");
}

function deriveProductName(idea: string): string {
  const seed =
    idea
      .replace(/[^a-zA-Z0-9 ]/g, " ")
      .split(/\s+/)
      .find((word) => word.length > 3 && !["launch", "with", "that", "platform", "startup"].includes(word.toLowerCase())) ??
    "Launch";

  return `${seed.charAt(0).toUpperCase()}${seed.slice(1).toLowerCase()}`;
}

function toSlug(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "launchforge"
  );
}
