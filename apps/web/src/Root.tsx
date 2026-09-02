import type { ReactNode } from "react";
import { App } from "./App";
import { ApprovalPage } from "./ApprovalPage";

/**
 * Minimal path router.
 *
 * The only route that needs to exist outside the dashboard is the approval page an email
 * link opens, so a full routing library would be more machinery than the app has routes.
 */
export function Root(): ReactNode {
  const approvalId = matchApprovalRoute(window.location.pathname);

  if (approvalId) {
    return <ApprovalPage approvalId={approvalId} />;
  }

  return <App />;
}

export function matchApprovalRoute(pathname: string): string | undefined {
  const match = /^\/approvals\/([A-Za-z0-9_-]+)\/?$/.exec(pathname);
  return match?.[1];
}
