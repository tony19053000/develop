import type { Express } from "express";
import { NameComConfigurationError, SerpApiConfigurationError } from "@launchforge/integrations";
import type { AppContext } from "../context.js";
import { ApiError } from "../errors.js";

export function registerResearchRoutes(app: Express, ctx: AppContext): void {
  app.post("/api/projects/:projectId/research/market", async (request, response, next) => {
    try {
      const existingProject = await ctx.projects.findById(request.params.projectId);

      if (!existingProject) {
        throw new ApiError(404, "Project not found.");
      }

      ctx.publishEvent({
        projectId: existingProject.id,
        agent: "market_brand",
        level: "info",
        message: "Market & Brand Agent started SerpApi research."
      });

      const research = await ctx.marketBrand.research({
        projectId: existingProject.id,
        idea: existingProject.idea
      });
      const project = await ctx.projects.saveMarketResearch(existingProject.id, research);

      ctx.publishEvent({
        projectId: project.id,
        agent: "market_brand",
        level: "success",
        message: `Market research complete. Brand direction created: ${research.brand.name}.`
      });

      response.json({ project, research });
    } catch (error) {
      if (error instanceof SerpApiConfigurationError) {
        next(new ApiError(424, error.message));
        return;
      }

      next(error);
    }
  });

  app.post("/api/projects/:projectId/research/domains", async (request, response, next) => {
    try {
      const existingProject = await ctx.projects.findById(request.params.projectId);

      if (!existingProject) {
        throw new ApiError(404, "Project not found.");
      }

      ctx.publishEvent({
        projectId: existingProject.id,
        agent: "domain",
        level: "info",
        message: "Domain Agent started name.com availability search."
      });

      const research = await ctx.domain.research({
        projectId: existingProject.id,
        idea: existingProject.idea,
        ...(existingProject.marketResearch ? { marketResearch: existingProject.marketResearch } : {})
      });
      const project = await ctx.projects.saveDomainResearch(existingProject.id, research);

      ctx.publishEvent({
        projectId: project.id,
        agent: "domain",
        level: "success",
        message: research.recommendedDomain
          ? `Domain research complete. Recommended ${research.recommendedDomain.domainName}.`
          : "Domain research complete. No purchasable recommendation found."
      });

      response.json({ project, research });
    } catch (error) {
      if (error instanceof NameComConfigurationError) {
        next(new ApiError(424, error.message));
        return;
      }

      next(error);
    }
  });
}
