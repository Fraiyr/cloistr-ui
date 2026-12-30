/**
 * Keeps a bunker sign-in across a reload.
 *
 * A signer that paired by a one-time secret knows this app by its client key.
 * That key lived in page memory, so every reload came back as a stranger. It is
 * now kept in THIS origin's localStorage: no other app can read it, and it is
 * never in a cookie.
 *
 * What someone who gets it could do: ask the signer to sign and decrypt as this
 * person, as far as the signer's grant for this app allows, without a prompt if
 * the signer does not ask. It is not the person's own key. It is used only
 * while the shared session is still this very sign-in, and deleted as soon as
 * it is not: on sign-out here, and when the app next opens after a sign-out or
 * a different sign-in anywhere else. Signing out does not take the grant back:
 * for that the person removes the app in their signer.
 */
import { withoutBunkerSecret } from './bunkerAddress.js';
import { getSharedSession, signedOutAt } from './session.js';

const KEY = 'cloistr:bunker:pairing';

export interface BunkerPairing {
  /** Without its secret. */
  address: string;
  pubkey: string;
  clientSecretKey: string;
  savedAt: number;
}

export function savePairing(
  address: string,
  pubkey: string,
  signer: { getClientSecretKey?: () => string },
): void {
  const clientSecretKey = signer.getClientSecretKey?.();
  if (!clientSecretKey) return;
  const pairing: BunkerPairing = {
    address: withoutBunkerSecret(address),
    pubkey,
    clientSecretKey,
    savedAt: Math.max(Date.now(), signedOutAt() + 1),
  };
  try {
    localStorage.setItem(KEY, JSON.stringify(pairing));
  } catch {
    // Storage is blocked: the sign-in lasts until the next reload.
  }
}

/**
 * With a client key: only if the kept one is that. Another tab of this app
 * shares the storage, and may have signed in anew since.
 */
export function forgetPairing(onlyClientKey?: string | null): void {
  try {
    if (onlyClientKey !== undefined) {
      const kept = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<BunkerPairing> | null;
      if (!kept || kept.clientSecretKey !== onlyClientKey) return;
    }
    localStorage.removeItem(KEY);
  } catch {
    // Storage is blocked: nothing was kept.
  }
}

/** The pairing to restore, if the shared session is still that sign-in. */
export function readPairing(): BunkerPairing | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === null) return null;
    const p = JSON.parse(raw) as Partial<BunkerPairing>;
    const session = getSharedSession();
    if (
      p.address && p.pubkey && p.clientSecretKey && p.savedAt &&
      signedOutAt() < p.savedAt &&
      session?.method === 'nip46' &&
      session.pubkey === p.pubkey &&
      session.bunkerUrl === p.address
    ) {
      return p as BunkerPairing;
    }
  } catch {
    // Damaged: forget it below.
  }
  forgetPairing();
  return null;
}
