import { useEffect, useState, type ReactNode } from "react";
import { LockKeyhole, ShieldCheck, ShieldX } from "lucide-react";
import { decideApproval, fetchPublicApproval, type PublicApproval } from "./api";

interface ApprovalPageProps {
  approvalId: string;
}

/**
 * The page an emailed approval link opens.
 *
 * The single-use token arrives in the URL fragment, which browsers never transmit to a
 * server, so it stays out of access logs and referrer headers. We read it once, drop it
 * from the address bar, and submit it in the request body.
 */
export function ApprovalPage({ approvalId }: ApprovalPageProps): ReactNode {
  const [approval, setApproval] = useState<PublicApproval | null>(null);
  const [token] = useState(() => readTokenFromFragment());
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isDeciding, setIsDeciding] = useState(false);
  const [outcome, setOutcome] = useState<"approved" | "rejected" | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        setApproval(await fetchPublicApproval(approvalId));
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : "Unable to load this approval.");
      } finally {
        setIsLoading(false);
      }
    })();
  }, [approvalId]);

  async function decide(decision: "approve" | "reject") {
    setIsDeciding(true);
    setError(null);

    try {
      await decideApproval(approvalId, decision, token);
      setOutcome(decision === "approve" ? "approved" : "rejected");
      setApproval(await fetchPublicApproval(approvalId));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to record this decision.");
    } finally {
      setIsDeciding(false);
    }
  }

  if (isLoading) {
    return (
      <div className="auth-shell">
        <p className="auth-checking">Loading approval…</p>
      </div>
    );
  }

  if (!approval) {
    return (
      <div className="auth-shell">
        <div className="auth-card">
          <h1>Approval unavailable</h1>
          <p className="auth-error" role="alert">
            {error ?? "This approval no longer exists."}
          </p>
        </div>
      </div>
    );
  }

  const isPending = approval.status === "pending";

  return (
    <div className="auth-shell">
      <section className="auth-card approval-page" aria-labelledby="approval-title">
        <p className="eyebrow">LaunchForge · AgentLatch</p>
        <h1 id="approval-title">Approval required</h1>

        <p className="auth-intro">
          <LockKeyhole size={14} aria-hidden="true" />
          <span>{approval.explanation}</span>
        </p>

        <dl className="approval-details">
          <dt>Action</dt>
          <dd>{approval.actionType}</dd>
          <dt>Resource</dt>
          <dd>{approval.resource}</dd>
          <dt>Requested by</dt>
          <dd>{approval.requestedBy} agent</dd>
          <dt>Risk</dt>
          <dd>{approval.decision.replaceAll("_", " ")}</dd>
          <dt>Reason</dt>
          <dd>{approval.reason}</dd>
        </dl>

        {error ? (
          <p className="auth-error" role="alert">
            {error}
          </p>
        ) : null}

        {outcome ? (
          <p className="approval-outcome" role="status">
            You {outcome} this request. You can close this page.
          </p>
        ) : null}

        {isPending && !outcome ? (
          <div className="approval-actions">
            <button
              className="approve-btn"
              type="button"
              disabled={isDeciding}
              onClick={() => void decide("approve")}
            >
              <ShieldCheck size={16} aria-hidden="true" />
              <span>Approve</span>
            </button>
            <button
              className="reject-btn"
              type="button"
              disabled={isDeciding}
              onClick={() => void decide("reject")}
            >
              <ShieldX size={16} aria-hidden="true" />
              <span>Reject</span>
            </button>
          </div>
        ) : null}

        {!isPending && !outcome ? (
          <p className="approval-outcome" role="status">
            This request is already {approval.status}
            {approval.decidedBy ? ` (by ${approval.decidedBy})` : ""}.
          </p>
        ) : null}

        <p className="auth-hint">
          {isPending
            ? `This link authorizes one decision and expires ${new Date(approval.tokenExpiresAt).toLocaleString()}.`
            : "No further action is possible on this request."}
        </p>
      </section>
    </div>
  );
}

/**
 * Reads the token from `location.hash` and immediately strips it from the address bar, so
 * it is not left in the URL for a screenshot, a shoulder-surfer, or the history entry.
 */
function readTokenFromFragment(): string | undefined {
  if (typeof window === "undefined") {
    return undefined;
  }

  const fragment = window.location.hash.replace(/^#/, "");
  const token = new URLSearchParams(fragment).get("token") ?? undefined;

  if (token) {
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  }

  return token;
}
