import { useState, type FormEvent, type ReactNode } from "react";
import { LockKeyhole, Rocket } from "lucide-react";
import { signIn, signUp, type SessionUser } from "./api";

interface AuthGateProps {
  onAuthenticated: (user: SessionUser) => void;
}

/**
 * Sign-in / sign-up screen shown until a session exists.
 *
 * LaunchForge approves paid domain registrations and provisions real infrastructure, so
 * every consequential route requires an authenticated owner. This is the front door.
 */
export function AuthGate({ onAuthenticated }: AuthGateProps): ReactNode {
  const [mode, setMode] = useState<"sign_in" | "sign_up">("sign_in");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setIsSubmitting(true);

    try {
      const user =
        mode === "sign_up"
          ? await signUp({ email, password, ...(displayName.trim() ? { displayName } : {}) })
          : await signIn({ email, password });

      onAuthenticated(user);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Authentication failed.");
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <div className="auth-shell">
      <form className="auth-card" onSubmit={(event) => void handleSubmit(event)}>
        <div className="auth-brand">
          <Rocket size={22} aria-hidden="true" />
          <div>
            <strong>LaunchForge</strong>
            <span>AI Launch Command Center</span>
          </div>
        </div>

        <p className="auth-intro">
          <LockKeyhole size={14} aria-hidden="true" />
          <span>
            Launches register domains and provision infrastructure. Sign in so every approval has an
            accountable owner.
          </span>
        </p>

        <label htmlFor="auth-email">Email</label>
        <input
          id="auth-email"
          type="email"
          autoComplete="email"
          required
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />

        {mode === "sign_up" ? (
          <>
            <label htmlFor="auth-name">Display name</label>
            <input
              id="auth-name"
              type="text"
              autoComplete="name"
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
            />
          </>
        ) : null}

        <label htmlFor="auth-password">Password</label>
        <input
          id="auth-password"
          type="password"
          autoComplete={mode === "sign_up" ? "new-password" : "current-password"}
          required
          minLength={12}
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
        {mode === "sign_up" ? <small className="auth-hint">At least 12 characters.</small> : null}

        {error ? (
          <p className="auth-error" role="alert">
            {error}
          </p>
        ) : null}

        <button className="auth-submit" type="submit" disabled={isSubmitting}>
          {isSubmitting ? "Working…" : mode === "sign_up" ? "Create account" : "Sign in"}
        </button>

        <button
          className="auth-switch"
          type="button"
          onClick={() => {
            setMode(mode === "sign_up" ? "sign_in" : "sign_up");
            setError(null);
          }}
        >
          {mode === "sign_up" ? "Already have an account? Sign in" : "New here? Create an account"}
        </button>
      </form>
    </div>
  );
}
