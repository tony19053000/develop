import { describe, expect, it, vi } from "vitest";
import { DEVELOPMENT_APPROVAL_SECRET, InsecureConfigurationError, loadConfig } from "./config.js";

const base = { DATA_DIR: "/tmp/launchforge-config-test" };

describe("Configuration safety", () => {
  it("refuses to start a production server signing approvals with the public default", () => {
    expect(() => loadConfig({ ...base, NODE_ENV: "production" } as never)).toThrow(InsecureConfigurationError);

    // A blank value is the same as unset, and must be caught the same way.
    expect(() =>
      loadConfig({ ...base, NODE_ENV: "production", APPROVAL_TOKEN_SECRET: "" } as never)
    ).toThrow(InsecureConfigurationError);
  });

  it("starts in production once a real secret is configured", () => {
    const config = loadConfig({
      ...base,
      NODE_ENV: "production",
      APPROVAL_TOKEN_SECRET: "a-long-random-production-approval-secret"
    } as never);

    expect(config.APPROVAL_TOKEN_SECRET).not.toBe(DEVELOPMENT_APPROVAL_SECRET);
  });

  it("warns rather than failing when the default is used outside production", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const config = loadConfig({ ...base, NODE_ENV: "development" } as never);

    expect(config.APPROVAL_TOKEN_SECRET).toBe(DEVELOPMENT_APPROVAL_SECRET);
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0]?.[0])).toContain("can be forged");

    warn.mockRestore();
  });

  it("rejects a secret too short to be worth signing with", () => {
    expect(() => loadConfig({ ...base, APPROVAL_TOKEN_SECRET: "tooshort" } as never)).toThrow();
  });
});
