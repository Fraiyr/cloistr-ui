/**
 * Checks every connection as it becomes the page's, for both auth providers.
 *
 * A restore that began before a sign-out, or an approval that arrives after
 * Cancel, may not save the shared session (lib/session.ts), and the page may
 * not stay signed in through it either: it goes back to the connection it had,
 * or to none.
 */
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { useNostrAuth } from '../auth/index.js';
import type { KeyIdentity, SignerInterface } from '../auth/index.js';
import {
  checkSharedSave,
  clearSharedSessionWrittenHere,
  endsConnection,
  getSharedSession,
  saveSharedSession,
  watchForSignOut,
  type SharedSession,
} from './session.js';
import { takeOrigin } from './connectionOrigin.js';
import { activeBunkerUrl, fetchSignerKeysIfSignedIn, signerHasHeld, signerSessionPubkey } from './signerReauth.js';
import { forgetPairing, savePairing } from './bunkerPairing.js';
import { whenSessionMayHaveChanged } from './signedOutElsewhere.js';

/** Someone else's page must not stay open long for a signer that does not answer. */
const KEYS_LIMIT_MS = 5_000;
/** At most this often the signer is asked whose session it has. */
const ASK_SIGNER_EVERY_MS = 5_000;

interface Good {
  identity: KeyIdentity;
  signer: SignerInterface;
  keys: KeyIdentity[];
}

export function useConnectionGuard(opts: {
  /** Save and clear the shared session with the connection (SharedAuthProvider). */
  ownsSharedSession: boolean;
  /** Asked for this browser's keys before the page lets go for someone else. */
  signerUrl: string;
  /** Who the app shows without a connection (BackendAuthProvider's own token). */
  account?: string | null;
  /**
   * The signer's session is somebody else's now, though the shared one still names
   * this person: this page has just let go, and `account` can be offered.
   */
  onSomeoneElseAtSigner?: (account: { pubkey: string; name?: string }) => void;
  /** Someone signed out, or in as someone else, in another tab: this page has just let go. */
  onSignedOutElsewhere?: () => void;
}): {
  /** Let go of the connection on this page only. What a reload needs stays. */
  letGoHere: () => void;
} {
  const { authState, signer, registerKey, setKeys, disconnect } = useNostrAuth();
  const act = useRef({ registerKey, setKeys, disconnect });
  act.current = { registerKey, setKeys, disconnect };
  const own = opts.ownsSharedSession;
  const signedOutElsewhere = useRef(opts.onSignedOutElsewhere);
  signedOutElsewhere.current = opts.onSignedOutElsewhere;
  const someoneElseAtSigner = useRef(opts.onSomeoneElseAtSigner);
  someoneElseAtSigner.current = opts.onSomeoneElseAtSigner;

  const before = useRef({ connected: authState?.isConnected ?? false, signer, pubkey: authState?.pubkey });
  const good = useRef<Good | null>(null);
  const dropping = useRef(false);
  const keepPairing = useRef(false);
  /** The bunker client key this page is connected with, if any. */
  const clientKey = useRef<string | null>(null);
  /** How things stood when the page took its present connection. */
  const taken = useRef<{ stillSignedIn: () => boolean; shared: string | null } | null>(null);

  const { isConnected, pubkey, method, keys } = authState ?? {};
  // Before the browser draws: a refused connection must not show even briefly.
  useLayoutEffect(() => {
    const was = before.current;
    before.current = { connected: !!isConnected, signer, pubkey };

    if (!isConnected) {
      good.current = null;
      taken.current = null;
      // Not for a connection refused below: the shared session may be a newer one.
      if (was.connected && own && !dropping.current) clearSharedSessionWrittenHere();
      // Only this page's own: the person's own sign-out deletes any (lib/signOut.ts).
      if (was.connected && !keepPairing.current) forgetPairing(clientKey.current);
      clientKey.current = null;
      keepPairing.current = false;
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
      // It worked: a dialog that goes with the page it was on cannot see that,
      // and would give the sign-in up.
      if (own && origin && 'signIn' in origin) origin.signIn.done();
      if (origin && 'signIn' in origin) {
        if (method === 'nip46' && known && signer) savePairing(known, pubkey, signer);
        else forgetPairing(); // one from an earlier sign-in
      }
      if (origin || connectedNow) taken.current = { stillSignedIn: watchForSignOut(), shared: sharedPubkey() };
    }
    if (signer) {
      clientKey.current = signer.getClientSecretKey?.() ?? null;
      const identity = keys?.find((k) => k.pubkey === pubkey) ?? { pubkey, method };
      good.current = { identity: { ...identity, method }, signer, keys: keys ?? [] };
    }
  }, [isConnected, pubkey, method, keys, signer, own]);

  // A sign-out, or a sign-in as someone else, in another tab or app.
  const { signerUrl } = opts;
  const me = (isConnected ? pubkey : opts.account) ?? null;
  useEffect(() => {
    if (!me) return;
    // Without a connection there is only the app's own login to compare with.
    const alone = isConnected ? null : { stillSignedIn: watchForSignOut(), shared: me };
    let stopped = false;
    let asking = false;

    const letGo = () => {
      stopped = true;
      taken.current = null;
      // The signer has been asked where it happened, and the shared session is
      // now someone else's or gone: touch neither.
      if (isConnected) {
        dropping.current = true;
        void act.current.disconnect();
      }
      signedOutElsewhere.current?.();
    };

    const look = () => {
      const then = alone ?? taken.current;
      if (stopped || !then) return;
      if (!then.stillSignedIn()) return letGo();
      const now = sharedPubkey();
      if (now === null || now === then.shared || now === me || keys?.some((k) => k.pubkey === now)) return;
      // Another key: someone else, or the same person's own. This page may know
      // only the key it signed in with, so ask the signer whose keys these are.
      if (asking) return;
      asking = true;
      void keysOfThisBrowser(signerUrl).then((list) => {
        asking = false;
        if (stopped) return;
        const own = [me, now].every((key) => list.some((k) => k.pubkey === key));
        if (!own) return letGo();
        then.shared = now;
        if (isConnected) {
          const known = keys ?? [];
          act.current.setKeys([...known, ...list.filter((k) => !known.some((o) => o.pubkey === k.pubkey))]);
        }
      });
    };
    // The signer's own page signs people in without writing the shared cookies. So
    // whenever someone comes back to this page, ask whose session the signer has.
    let askedSignerAt = 0;
    const lookAtSigner = () => {
      const now = Date.now();
      if (stopped || document.visibilityState === 'hidden' || now - askedSignerAt < ASK_SIGNER_EVERY_MS) return;
      if (!signerHasHeld(me) || !restsOnSigner(me, keys)) return;
      askedSignerAt = now;
      void signerSessionPubkey(signerUrl).then(async (holder) => {
        if (stopped || !holder || holder === me || keys?.some((k) => k.pubkey === holder)) return;
        // It may be a key of the same person that this page does not know.
        const list = await keysOfThisBrowser(signerUrl);
        if (stopped || !list.length || list.some((k) => k.pubkey === me)) return;
        letGo();
        someoneElseAtSigner.current?.({ pubkey: holder, name: list.find((k) => k.pubkey === holder)?.name });
      });
    };
    window.addEventListener('focus', lookAtSigner);
    document.addEventListener('visibilitychange', lookAtSigner);

    if (alone) look(); // it may have happened while the app was closed
    const stop = whenSessionMayHaveChanged(look);
    return () => {
      stopped = true;
      stop();
      window.removeEventListener('focus', lookAtSigner);
      document.removeEventListener('visibilitychange', lookAtSigner);
    };
  }, [isConnected, me, keys, signerUrl]);

  const letGoHere = useCallback(() => {
    dropping.current = true;
    keepPairing.current = true;
    void act.current.disconnect();
  }, []);
  return { letGoHere };
}

/** Empty when nobody is signed in to the signer, or it does not say in time. */
async function keysOfThisBrowser(signerUrl: string): Promise<KeyIdentity[]> {
  const late = new Promise<null>((resolve) => setTimeout(() => resolve(null), KEYS_LIMIT_MS));
  const listed = await Promise.race([fetchSignerKeysIfSignedIn(signerUrl).catch(() => null), late]);
  return ((listed ?? []) as Array<{ id: string; pubkey?: string; name?: string }>).map((k) => ({
    pubkey: k.pubkey ?? k.id,
    method: 'nip46' as const,
    name: k.name,
  }));
}

/** Is the shared session this person's, and one that lives at the Cloistr signer? */
function restsOnSigner(me: string, keys: KeyIdentity[] | undefined): boolean {
  try {
    const s = getSharedSession();
    return s?.method === 'nip46' && !s.bunkerUrl && (s.pubkey === me || !!keys?.some((k) => k.pubkey === s.pubkey));
  } catch {
    return false;
  }
}

function sharedPubkey(): string | null {
  try {
    return getSharedSession()?.pubkey ?? null;
  } catch {
    return null;
  }
}

/** @cloistr/auth's storage key for a bunker connection (context.js). */
function rememberedBunkerUrl(): string | undefined {
  try {
    return localStorage.getItem('cloistr:auth:bunkerUrl') || undefined;
  } catch {
    return undefined;
  }
}
