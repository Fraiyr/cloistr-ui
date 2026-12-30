/**
 * Which restore or sign-in produced a connection.
 *
 * saveSharedSession needs to know (lib/session.ts), and "a sign-in is open" is
 * not an answer: an old restore can finish while the person is signing in. So
 * the origin travels with the connection itself, by its signer object.
 *
 * connectNip07 and connectNip46 from useNostrAuth() keep their signer to
 * themselves. For those a sign-in CLAIMS the next connection of its kind;
 * restores in this library never use them, and always name their signer.
 */
import type { AuthMethod } from '@cloistr/auth';
import { withoutBunkerSecret } from './bunkerAddress.js';
import type { SaveOrigin, SignInAttempt } from './session.js';

const origins = new WeakMap<object, { origin: SaveOrigin; landed: boolean }>();

/** Record what produced this signer. */
export function bindConnection(signer: object, origin: SaveOrigin, landed = false): void {
  origins.set(signer, { origin, landed });
}

export function originOfConnection(signer: object | null | undefined): SaveOrigin | undefined {
  return signer ? origins.get(signer)?.origin : undefined;
}

export interface ConnectionClaim {
  /** The connect failed: no connection will come. */
  release(): void;
  /** For a claim that waits: the link was approved, by this signer if known. */
  approved(signer?: unknown): void;
}

interface Claim {
  attempt: SignInAttempt;
  method: AuthMethod;
  bunkerUrl?: string;
  waiting: boolean;
}
let claims: Claim[] = [];

/**
 * The connection about to be made through useNostrAuth() belongs to this
 * sign-in. An app with its own sign-in screen, inside SharedAuthProvider:
 *
 *     const attempt = beginSignIn();
 *     const claim = claimConnection(attempt, { method: 'nip07' });
 *     await connectNip07();        // reports a refusal through authState.error
 *     // it failed, or the person cancelled:
 *     claim.release(); attempt.abandon();
 *     // it worked:
 *     attempt.done();
 *
 * `untilApproved`: matches nothing before approved() is called.
 */
export function claimConnection(
  attempt: SignInAttempt,
  kind: { method: AuthMethod; bunkerUrl?: string; untilApproved?: boolean },
): ConnectionClaim {
  const claim: Claim = {
    attempt,
    method: kind.method,
    // Compared, never kept whole: the connection may report it without its secret.
    bunkerUrl: kind.bunkerUrl && withoutBunkerSecret(kind.bunkerUrl),
    waiting: !!kind.untilApproved,
  };
  const release = () => {
    claims = claims.filter((c) => c !== claim);
  };
  claims.push(claim);
  return {
    release,
    approved(signer) {
      if (signer && typeof signer === 'object') {
        bindConnection(signer, { signIn: attempt });
        release();
      } else {
        claim.waiting = false;
      }
    },
  };
}

/**
 * The origin of a connection that has just become the page's, once: later
 * switches back to the same signer are not a new connection.
 */
export function takeOrigin(c: {
  signer: object | null | undefined;
  method: AuthMethod;
  bunkerUrl?: string;
}): SaveOrigin | undefined {
  const bound = c.signer ? origins.get(c.signer) : undefined;
  if (bound) {
    if (bound.landed) return undefined;
    bound.landed = true;
    return bound.origin;
  }
  // The newest claim of this kind: an older one still open was given up.
  const claim = [...claims]
    .reverse()
    .find(
      (k) =>
        !k.waiting &&
        k.method === c.method &&
        (!k.bunkerUrl || !c.bunkerUrl || k.bunkerUrl === withoutBunkerSecret(c.bunkerUrl)),
    );
  if (!claim) return undefined;
  claims = claims.filter((k) => k !== claim);
  const origin: SaveOrigin = { signIn: claim.attempt };
  if (c.signer) bindConnection(c.signer, origin, true);
  return origin;
}
