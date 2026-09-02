import { describe, expect, it, vi } from "vitest";
import { createAgentLatchPolicyEngine, toolActionRequestSchema, approvalRequestSchema } from "@launchforge/agentlatch";
import { buildApprovalNotification, EmailNotificationService } from "./notifications.js";

function sampleApproval() {
  const actionRequest = toolActionRequestSchema.parse({
    projectId: "project-1",
    requestedBy: "domain",
    actionType: "namecom.registerDomain",
    resource: "preporbit.dev",
    payload: { domainName: "preporbit.dev", years: 1 },
    reason: "Register the recommended launch domain."
  });

  return approvalRequestSchema.parse({
    projectId: "project-1",
    actionRequest,
    decision: createAgentLatchPolicyEngine().evaluate(actionRequest),
    status: "pending",
    approvalUrl: "http://localhost:5173/approvals/approval-1",
    tokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString()
  });
}

describe("Approval notifications", () => {
  it("puts the token in the URL fragment, never the query string", () => {
    const notification = buildApprovalNotification({
      approval: sampleApproval(),
      token: "signed-token-value",
      recipient: "founder@example.com"
    });

    expect(notification.approvalUrl).toContain("#token=signed-token-value");
    expect(notification.approvalUrl).not.toContain("?token=");

    // A fragment is never sent to the server, so it cannot reach access logs.
    const url = new URL(notification.approvalUrl);
    expect(url.search).toBe("");
    expect(url.hash).toBe("#token=signed-token-value");
  });

  it("describes the action, risk, and reason so the approver can decide", () => {
    const notification = buildApprovalNotification({
      approval: sampleApproval(),
      token: "signed-token-value",
      recipient: "founder@example.com"
    });

    expect(notification.subject).toContain("namecom.registerDomain");
    expect(notification.text).toContain("preporbit.dev");
    expect(notification.text).toContain("HIGH RISK APPROVAL");
    expect(notification.text).toContain("Register the recommended launch domain.");
    expect(notification.html).toContain("Review this request");
  });

  it("escapes untrusted values into the HTML body", () => {
    const approval = sampleApproval();
    approval.actionRequest.resource = '<img src=x onerror="alert(1)">';

    const notification = buildApprovalNotification({
      approval,
      token: "signed-token-value",
      recipient: "founder@example.com"
    });

    expect(notification.html).not.toContain("<img src=x");
    expect(notification.html).toContain("&lt;img src=x");
  });

  it("logs the approval link when SMTP is not configured and says so", async () => {
    const logger = { info: vi.fn() };
    const service = new EmailNotificationService(undefined, logger);

    expect(service.transport).toBe("log");

    const notification = await service.sendApprovalRequest({
      approval: sampleApproval(),
      token: "signed-token-value",
      recipient: "founder@example.com"
    });

    expect(logger.info).toHaveBeenCalledOnce();
    expect(String(logger.info.mock.calls[0]?.[0])).toContain(notification.approvalUrl);
  });

  it("reports the smtp transport when a mail server is configured", () => {
    const service = new EmailNotificationService({
      host: "smtp.example.com",
      port: 587,
      from: "LaunchForge <no-reply@example.com>"
    });

    expect(service.transport).toBe("smtp");
  });
});
