import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApprovalPage } from "./ApprovalPage.js";
import { matchApprovalRoute } from "./Root.js";

const fetchMock = vi.fn<typeof fetch>();

function okJson(body: unknown): Response {
  return { ok: true, json: async () => body } as Response;
}

const pendingApproval = {
  id: "approval-1",
  projectId: "project-1",
  status: "pending",
  actionType: "namecom.registerDomain",
  resource: "preporbit.dev",
  requestedBy: "domain",
  reason: "Register the recommended launch domain.",
  decision: "HIGH_RISK_APPROVAL",
  category: "paid-domain-registration",
  explanation: "Domain registration is a paid ownership action and requires high-risk approval.",
  tokenExpiresAt: "2026-09-03T00:00:00.000Z",
  createdAt: "2026-09-02T00:00:00.000Z"
};

beforeEach(() => {
  globalThis.fetch = fetchMock;
  window.history.replaceState(null, "", "/approvals/approval-1#token=signed-token-value");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

describe("Approval page", () => {
  it("routes /approvals/:id to the approval page", () => {
    expect(matchApprovalRoute("/approvals/approval-1")).toBe("approval-1");
    expect(matchApprovalRoute("/approvals/approval-1/")).toBe("approval-1");
    expect(matchApprovalRoute("/")).toBeUndefined();
    expect(matchApprovalRoute("/approvals")).toBeUndefined();
  });

  it("renders what is being approved and strips the token from the address bar", async () => {
    fetchMock.mockResolvedValue(okJson({ approval: pendingApproval }));

    render(<ApprovalPage approvalId="approval-1" />);

    expect(await screen.findByText("namecom.registerDomain")).toBeInTheDocument();
    expect(screen.getByText("preporbit.dev")).toBeInTheDocument();
    expect(screen.getByText("HIGH RISK APPROVAL")).toBeInTheDocument();

    // The token was consumed from the fragment and removed from the visible URL.
    expect(window.location.hash).toBe("");
  });

  it("submits the token in the request body when approving", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);

      if (url.endsWith("/approve")) {
        expect(init?.method).toBe("POST");
        expect(JSON.parse(String(init?.body))).toEqual({ token: "signed-token-value" });
        return okJson({ approval: { ...pendingApproval, status: "approved" } });
      }

      return okJson({ approval: pendingApproval });
    });

    render(<ApprovalPage approvalId="approval-1" />);

    await user.click(await screen.findByRole("button", { name: /Approve/i }));

    expect(await screen.findByRole("status")).toHaveTextContent(/approved this request/i);

    // The token must never appear in a request URL.
    for (const call of fetchMock.mock.calls) {
      expect(String(call[0])).not.toContain("signed-token-value");
    }
  });

  it("offers no decision buttons for an approval that is already decided", async () => {
    fetchMock.mockResolvedValue(
      okJson({ approval: { ...pendingApproval, status: "consumed", decidedBy: "founder@example.com" } })
    );

    render(<ApprovalPage approvalId="approval-1" />);

    expect(await screen.findByRole("status")).toHaveTextContent(/already consumed/i);
    expect(screen.queryByRole("button", { name: /Approve/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Reject/i })).not.toBeInTheDocument();
  });
});
