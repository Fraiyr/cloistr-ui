/**
 * Checks every connection as it becomes the page's, for both auth providers.
 *
 * A restore that began before a sign-out, or an approval that arrives after
 * Cancel, may not save the shared session (lib/session.ts), and the page may
 * not stay signed in through it either: it goes back to the connection it had,
 * or to none.
 */
import { useLayoutEffect, useRef } from 'react';
import { useNostrAuth } from '../auth/index.js';
import type { KeyIdentity, SignerInterface } from '../auth/index.js';
import {
  checkSharedSave,
  clearSharedSessionWrittenHere,
  endsConnection,
  saveSharedSession,
  type SharedSession,
} from './session.js';
import { takeOrigin } from './connectionOrigin.js';
import { activeBunkerUrl } from './signerReauth.js';

interface Good {
  identity: KeyIdentity;
  signer: SignerInterface;
  keys: KeyIdentity[];
}

export function useConnectionGuard(opts: {
  /** Save and clear the shared session with the connection (SharedAuthProvider). */
  ownsSharedSession: boolean;
}): void {
  const { authState, signer, registerKey, setKeys, disconnect } = useNostrAuth();
  const act = useRef({ registerKey, setKeys, disconnect });
  act.current = { registerKey, setKeys, disconnect };
  const own = opts.ownsSharedSession;

  const before = useRef({ connected: authState?.isConnected ?? false, signer, pubkey: authState?.pubkey });
  const good = useRef<Good | null>(null);
  const dropping = useRef(false);

  const { isConnected, pubkey, method, keys } = authState ?? {};
  // Before the browser draws: a refused connection must not show even briefly.
  useLayoutEffect(() => {
    const was = before.current;
    before.current = { connected: !!isConnected, signer, pubkey };

    if (!isConnected) {
      good.current = null;
      // Not for a connection refused below: the shared session may be a newer one.
      if (was.connected && own && !dropping.current) clearSharedSessionWrittenHere();
      dropping.current = false;
      return;
    }
    if (!pubkey || !method) return;

    const connectedNow = !was.connected;
    if (connectedNow || signer !== was.signer || pubkey !== was.pubkey) {
      const known = activeBunkerUrl(keys ?? [], pubkey);
      const origin = takeOrigin({ signer, method, bunkerUrl: known });
      const session: SharedSession = {
        method,
        pubkey,
        bunkerUrl: method === 'nip46' ? (known ?? rememberedBunkerUrl()) : undefined,
      };
      if (origin && endsConnection(checkSharedSave(session, origin))) {
        const back = good.current;
        if (back) {
          act.current.setKeys(back.keys);
          act.current.registerKey(back.identity, back.signer, { activate: true });
        } else {
          dropping.current = true;
          void act.current.disconnect();
        }
        return;
      }
      // Switching keys, or wrapping the same signer, is not a new connection.
      if (own && (origin || connectedNow)) saveSharedSession(session, origin);
    }
    if (signer) {
      const identity = keys?.find((k) => k.pubkey === pubkey) ?? { pubkey, method };
      good.current = { identity: { ...identity, method }, signer, keys: keys ?? [] };
    }
  }, [isConnected, pubkey, method, keys, signer, own]);
}

/** @cloistr/auth's storage key for a bunker connection (context.js). */
function rememberedBunkerUrl(): string | undefined {
  try {
    return localStorage.getItem('cloistr:auth:bunkerUrl') || undefined;
  } catch {
    return undefined;
  }
}
