import { useEffect, useState } from 'react';
import { Spinner } from './Spinner.js';

/** After this long the gate says so, and offers a way out. */
export const GATE_SLOW_AFTER_MS = 10_000;

/**
 * AuthRestoreGate
 *
 * The single "Signing you in securely" view shown while a silent SSO restore
 * is in flight. Rendered by BOTH SharedAuthProvider and BackendAuthProvider so
 * the affordance is identical everywhere by construction.
 *
 * WHY THIS EXISTS
 *
 * The gate used to live inline in SharedAuthProvider only. BackendAuthProvider
 * — which backs the apps that additionally exchange the shared identity for a
 * server-side session token (mail) — rendered `children` straight through with
 * no gate at all. Each of those apps then invented its own placeholder:
 * cloistr-email rendered a bare "Loading...".
 *
 * The visible result, reported 2026-08-17 on mail.cloistr.xyz: the silent SSO
 * ran on page load, failed, and the user saw neither the fleet's
 * "Signing you in securely" message nor any explanation — mail simply looked
 * like a different product with a different sign-in from the rest of the suite.
 *
 * Keep this component the ONLY place that markup lives. A copy in an app is a
 * copy that will drift.
 */
export interface AuthRestoreGateProps {
  /**
   * Optional message shown when the silent restore FAILED rather than being in
   * flight. Without this a failed restore is indistinguishable from a slow one:
   * the app just lands on its login route with no explanation, which is exactly
   * the "fails silently" complaint this addresses.
   */
  error?: string | null;
  /** Show the app without waiting any longer. Must not end the session. */
  onContinue?: () => void;
}

export function AuthRestoreGate({ error, onContinue }: AuthRestoreGateProps) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), GATE_SLOW_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);

  return (
    <div
      aria-busy={!error}
      role="status"
      style={{
        // Dynamic viewport height. Mobile browsers shrink the visible area when
        // the URL bar appears, so a static viewport unit makes this full-screen
        // gate overflow and push its own content off-screen on a phone.
        minHeight: '100dvh',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: '1rem',
        background: 'var(--cloistr-bg)',
      }}
    >
      {!error && <Spinner size="xl" label="Signing you in securely" />}
      <p
        style={{
          color: 'var(--cloistr-text)',
          fontSize: '0.95rem',
          margin: 0,
        }}
      >
        {error
          ? 'Could not sign you in automatically'
          : slow
            ? 'This takes longer than usual.'
            : 'Signing you in securely…'}
      </p>
      {/* The reassuring line is the SPECIFIC one, not the adjective.
          "Securely" on its own is filler — every product says it, so it
          carries little signal for the people who need reassurance most.
          What actually settles someone during a wait is a concrete,
          checkable statement, and this one happens to be Cloistr's real
          differentiator at exactly this moment: NIP-46 means the private
          key stays in the signer and only a signature crosses the wire.
          Keep this claim literally true — if a flow is ever added where the
          key does leave the signer, this line must not be shown for it. */}
      <p
        style={{
          color: 'var(--cloistr-text-muted)',
          fontSize: '0.8125rem',
          margin: 0,
          maxWidth: '22rem',
          textAlign: 'center',
        }}
      >
        {error ?? 'Your private key stays in your signer — it is never sent to Cloistr.'}
      </p>
      {(slow || error) && (
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: '0.5rem' }}>
          {/* A reload: nothing of the app is on the page yet, and it starts every
              step afresh, the connections included. */}
          <button type="button" className="cloistr-btn cloistr-btn-primary" onClick={() => window.location.reload()}>
            Try again
          </button>
          {onContinue && (
            <button type="button" className="cloistr-btn cloistr-btn-secondary" onClick={onContinue}>
              Continue signed out
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Neutral placeholder while the provider asks the signer whether this browser
 * is signed in (see useSignerSessionHint). Deliberately blank: showing the
 * "signing you in" copy to an anonymous visitor would be untrue, and showing
 * the app would flash its signed-out page at a signed-in one. At most ~1s.
 */
export function AuthPendingView() {
  return (
    <div
      aria-busy="true"
      data-cloistr-auth-pending=""
      style={{ minHeight: '100dvh', background: 'var(--cloistr-bg)' }}
    />
  );
}
