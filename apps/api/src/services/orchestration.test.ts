import { describe, expect, it } from "vitest";
import { LAUNCH_STEP_CATALOGUE, findLaunchStep } from "@launchforge/shared";
import { isTransient } from "./orchestration.js";
import { ApiError } from "../errors.js";

describe("Launch pipeline catalogue", () => {
  it("is the single source of truth shared by the plan and the executor", () => {
    // Before the catalogue existed there were three hardcoded copies of this pipeline and
    // they had already drifted: the dashboard showed brand-positioning and
    // approval-boundary, which nothing ran, while the executor ran xano-provisioning and
    // esign-preparation, which the dashboard never showed.
    const ids = LAUNCH_STEP_CATALOGUE.map((step) => step.id);

    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("xano-provisioning");
    expect(ids).toContain("esign-preparation");
    expect(ids).not.toContain("brand-positioning");
    expect(ids).not.toContain("approval-boundary");
  });

  it("declares dependencies that only point at earlier steps", () => {
    const seen = new Set<string>();

    for (const step of LAUNCH_STEP_CATALOGUE) {
      for (const dependency of step.dependsOn) {
        // A dependency on a later step would make the pipeline unsatisfiable in order.
        expect(seen.has(dependency)).toBe(true);
      }

      seen.add(step.id);
    }
  });

  it("marks the steps a launch cannot survive losing as critical", () => {
    // Losing the website or the provisioned backend leaves nothing to deploy or document,
    // so those halt. Research, deployment, and documents degrade instead.
    expect(findLaunchStep("website-foundation")?.critical).toBe(true);
    expect(findLaunchStep("xano-provisioning")?.critical).toBe(true);
    expect(findLaunchStep("market-research")?.critical).toBe(false);
    expect(findLaunchStep("deployment-system")?.critical).toBe(false);
    expect(findLaunchStep("document-foundation")?.critical).toBe(false);
  });
});

describe("Transient failure detection", () => {
  it("retries rate limits, timeouts, and upstream 5xx", () => {
    expect(isTransient(new Error("429 rate limit exceeded"))).toBe(true);
    expect(isTransient(new Error("socket hang up"))).toBe(true);
    expect(isTransient(new Error("ETIMEDOUT: request timeout"))).toBe(true);
    expect(isTransient(new Error("Xano responded with 503"))).toBe(true);
    expect(isTransient(new ApiError(502, "Bad gateway"))).toBe(true);
    expect(isTransient(new ApiError(429, "Too many requests"))).toBe(true);
  });

  it("does not retry a failure that will repeat identically", () => {
    // A missing credential or a rejected payload fails the same way every time; retrying
    // only delays the report.
    expect(isTransient(new ApiError(424, "FOXIT_CLIENT_SECRET is required."))).toBe(false);
    expect(isTransient(new ApiError(409, "Approval is already consumed."))).toBe(false);
    expect(isTransient(new ApiError(400, "Validation failed."))).toBe(false);
    expect(isTransient(new Error("Domain is no longer purchasable."))).toBe(false);
  });
});
