import type { ApprovalRequest } from "@launchforge/agentlatch";

export interface ApprovalNotification {
  to: string;
  subject: string;
  text: string;
  html: string;
  approvalUrl: string;
}

export interface NotificationService {
  /**
   * Delivers a human approval request. Returns the message that was sent (or would have
   * been sent) so the caller can surface the link in the dashboard and in tests.
   */
  sendApprovalRequest(input: {
    approval: ApprovalRequest;
    token: string;
    recipient: string;
  }): Promise<ApprovalNotification>;
  readonly transport: "smtp" | "log";
}

export interface SmtpSettings {
  host: string;
  port: number;
  user?: string | undefined;
  password?: string | undefined;
  from: string;
}

/**
 * Builds the approval email.
 *
 * The single-use token travels in the URL *fragment*, not the query string. Browsers never
 * send a fragment to the server, so the token stays out of access logs, referrer headers,
 * and proxy records; the approval page reads it from `location.hash` and submits it in the
 * request body.
 */
export function buildApprovalNotification(input: {
  approval: ApprovalRequest;
  token: string;
  recipient: string;
}): ApprovalNotification {
  const { approval, token, recipient } = input;
  const approvalUrl = `${approval.approvalUrl}#token=${encodeURIComponent(token)}`;
  const risk = approval.decision.decision.replaceAll("_", " ");
  const expires = new Date(approval.tokenExpiresAt).toUTCString();

  const text = [
    "LaunchForge needs your approval before an AI agent can continue.",
    "",
    `Action:        ${approval.actionRequest.actionType}`,
    `Resource:      ${approval.actionRequest.resource}`,
    `Requested by:  ${approval.actionRequest.requestedBy} agent`,
    `Risk:          ${risk}`,
    `Reason:        ${approval.actionRequest.reason}`,
    "",
    `Review and decide: ${approvalUrl}`,
    "",
    `This link authorizes one decision and expires ${expires}.`,
    "If you did not expect this request, reject it."
  ].join("\n");

  const html = `<!doctype html>
<html>
  <body style="margin:0;padding:24px;background:#f4f5f7;font-family:system-ui,-apple-system,Segoe UI,sans-serif;color:#1c2029">
    <div style="max-width:520px;margin:0 auto;background:#fff;border:1px solid #e3e6ec;border-radius:12px;padding:28px">
      <p style="margin:0 0 4px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#6b7280">LaunchForge · AgentLatch</p>
      <h1 style="margin:0 0 16px;font-size:19px">Approval required</h1>
      <p style="margin:0 0 20px;font-size:14px;line-height:1.55">
        An AI agent requested an action that cannot run without a human decision.
      </p>
      <table style="width:100%;border-collapse:collapse;font-size:13px">
        ${row("Action", escapeHtml(approval.actionRequest.actionType))}
        ${row("Resource", escapeHtml(approval.actionRequest.resource))}
        ${row("Requested by", `${escapeHtml(approval.actionRequest.requestedBy)} agent`)}
        ${row("Risk", escapeHtml(risk))}
        ${row("Reason", escapeHtml(approval.actionRequest.reason))}
      </table>
      <p style="margin:24px 0 8px">
        <a href="${escapeHtml(approvalUrl)}"
           style="display:inline-block;padding:11px 20px;border-radius:8px;background:#2f5fe0;color:#fff;text-decoration:none;font-weight:600;font-size:14px">
          Review this request
        </a>
      </p>
      <p style="margin:16px 0 0;font-size:12px;color:#6b7280;line-height:1.5">
        This link authorizes one decision and expires ${escapeHtml(expires)}.
        If you did not expect this request, open it and reject it.
      </p>
    </div>
  </body>
</html>`;

  return {
    to: recipient,
    subject: `Approval required: ${approval.actionRequest.actionType} · ${approval.actionRequest.resource}`,
    text,
    html,
    approvalUrl
  };
}

/**
 * Sends approval emails over SMTP when it is configured, and otherwise logs the approval
 * link to the server console.
 *
 * The fallback is deliberate: a missing mail server must never block a launch or silently
 * swallow an approval request, and it must never be mistaken for a delivered email. The
 * `transport` field says which path is live, and the dashboard shows it.
 */
export class EmailNotificationService implements NotificationService {
  readonly transport: "smtp" | "log";

  constructor(
    private readonly settings: SmtpSettings | undefined,
    private readonly logger: Pick<Console, "info"> = console
  ) {
    this.transport = settings ? "smtp" : "log";
  }

  async sendApprovalRequest(input: {
    approval: ApprovalRequest;
    token: string;
    recipient: string;
  }): Promise<ApprovalNotification> {
    const notification = buildApprovalNotification(input);

    if (!this.settings) {
      this.logger.info(
        `[approval] ${notification.subject}\n[approval] Decide at: ${notification.approvalUrl}`
      );
      return notification;
    }

    const nodemailer = await import("nodemailer");
    const transporter = nodemailer.createTransport({
      host: this.settings.host,
      port: this.settings.port,
      secure: this.settings.port === 465,
      ...(this.settings.user && this.settings.password
        ? { auth: { user: this.settings.user, pass: this.settings.password } }
        : {})
    });

    await transporter.sendMail({
      from: this.settings.from,
      to: notification.to,
      subject: notification.subject,
      text: notification.text,
      html: notification.html
    });

    return notification;
  }
}

function row(label: string, value: string): string {
  return `<tr>
    <td style="padding:6px 12px 6px 0;color:#6b7280;vertical-align:top;white-space:nowrap">${label}</td>
    <td style="padding:6px 0;font-weight:500">${value}</td>
  </tr>`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
