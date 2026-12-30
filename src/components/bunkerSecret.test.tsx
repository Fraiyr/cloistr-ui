// @vitest-environment jsdom
/**
 * A bunker address's pairing secret is never stored, and signing in with a
 * bunker link still works.
 *
 * Real: @cloistr/auth with its NIP-46 client, both providers, the Sign In
 * dialog, cookies and localStorage. Fake: the relay (a WebSocket with a signer
 * behind it), fetch.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { createElement as h, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { finalizeEvent, generateSecretKey, getPublicKey, nip04, type Event } from 'nostr-tools';

vi.mock('qrcode', () => ({ default: { toCanvas: () => Promise.resolve() }, toCanvas: () => Promise.resolve() }));

import { useNostrAuth, AuthProvider } from '../auth/index.js';
import { SharedAuthProvider } from './SharedAuthProvider.js';
import { BackendAuthProvider, useBackendAuth } from './BackendAuthProvider.js';
import { LoginModal } from './LoginModal.js';
import * as session from '../lib/session.js';
import { withoutBunkerSecret } from '../lib/bunkerAddress.js';
import { endSignerSession } from '../lib/signOut.js';

declare const jsdom: { reconfigure(o: { url: string }): void };

const SIGNER = 'https://signer.cloistr.xyz';
const sk = generateSecretKey();
const PK = getPublicKey(sk);
const SECRET = 'deadbeefcafe0123deadbeefcafe0123';
const CLEAN = `bunker://${PK}?relay=wss%3A%2F%2Frelay.test`;
const LINK = `${CLEAN}&secret=${SECRET}`;

/** Strict, as our signer is: a client it does not know gets in by an unused secret only. */
let strict = false;
let unused: Set<string>;
let known: Set<string>;
let connects: Array<{ client: string; secret: string }>;

/** What the signer answers a connect with, when it says no. */
let refusal: string | null = null;

/** A relay with the signer for `sk` listening on it. */
class SignerSocket {
  static OPEN = 1;
  readyState = 1;
  onopen?: () => void;
  onmessage?: (m: { data: string }) => void;
  onclose?: () => void;
  onerror?: () => void;
  constructor() {
    setTimeout(() => this.onopen?.(), 0);
  }
  send(raw: string) {
    const [type, event] = JSON.parse(raw) as [string, Event];
    if (type !== 'EVENT') return;
    const req = JSON.parse(nip04.decrypt(sk, event.pubkey, event.content)) as { id: string; method: string; params: string[] };
    if (req.method === 'connect') {
      connects.push({ client: event.pubkey, secret: req.params[1] });
      if (unused.delete(req.params[1])) known.add(event.pubkey);
    }
    const no = strict && !known.has(event.pubkey) ? 'unauthorized' : req.method === 'connect' ? refusal : null;
    const answer = no ? { error: no } : { result: resultOf(req) };
    const reply = finalizeEvent(
      {
        kind: 24133,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['p', event.pubkey]],
        content: nip04.encrypt(sk, event.pubkey, JSON.stringify({ id: req.id, ...answer })),
      },
      sk,
    );
    setTimeout(() => this.onmessage?.({ data: JSON.stringify(['EVENT', 's', reply]) }), 0);
  }
  close() {}
  addEventListener() {}
  removeEventListener() {}
}
function resultOf(req: { method: string; params: string[] }): string {
  if (req.method === 'get_public_key') return PK;
  if (req.method === 'sign_event') return JSON.stringify(finalizeEvent(JSON.parse(req.params[0]), sk));
  return 'ack';
}

const soon = <T,>(check: () => T) => vi.waitFor(check, { timeout: 4000, interval: 10 });
const everythingStored = () =>
  decodeURIComponent(document.cookie) +
  JSON.stringify(Object.entries(localStorage)) +
  JSON.stringify(Object.entries(sessionStorage));

let root: Root;
let page: ReturnType<typeof useNostrAuth>;
let writes: string[];

function Page() {
  page = useNostrAuth();
  const [open, setOpen] = useState(true);
  return h(LoginModal, { isOpen: open, onClose: () => setOpen(false), signerUrl: SIGNER });
}
function render(node: Parameters<Root['render']>[0]) {
  root = createRoot(document.body.appendChild(document.createElement('div')));
  root.render(node);
}
const shared = () => h(SharedAuthProvider, { autoConnect: false, signerUrl: SIGNER, children: h(Page) });

async function submitLink() {
  const button = (text: string) =>
    soon(() => {
      const b = [...document.querySelectorAll('.cloistr-modal button')].find((e) => e.textContent?.trim() === text);
      if (!b) throw new Error(`no button ${text}`);
      return b as HTMLButtonElement;
    });
  (await button('Other ways to sign in')).click();
  (await button('Remote signer')).click();
  const input = await soon(() => {
    const el = document.querySelector<HTMLInputElement>('#bunker-url');
    if (!el) throw new Error('no bunker field');
    return el;
  });
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, LINK);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 50));
  input.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
}
async function signInWithLink() {
  await submitLink();
  await soon(() => expect(page.authState.isConnected).toBe(true));
}

beforeAll(() => jsdom.reconfigure({ url: 'https://tasks.cloistr.xyz/' }));
beforeEach(() => {
  refusal = null;
  strict = false;
  unused = new Set([SECRET]);
  known = new Set();
  connects = [];
  document.cookie.split(';').forEach((c) => {
    const n = c.split('=')[0].trim();
    if (n) document.cookie = `${n}=; domain=.cloistr.xyz; path=/; max-age=0`;
  });
  localStorage.clear();
  sessionStorage.clear();
  (window as unknown as { __CLOISTR_CONFIG__: object }).__CLOISTR_CONFIG__ = {
    signerUrl: SIGNER, baseDomain: 'cloistr.xyz', environment: 'production',
  };
  session.__resetSignOutWatch();
  vi.stubGlobal('WebSocket', SignerSocket);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const u = String(url);
    const res = (b: unknown) => new Response(JSON.stringify(b));
    if (u.endsWith('/api/v1/session')) return res({ authenticated: false });
    if (u.endsWith('/auth/challenge')) return res({ challenge: 'c', nonce: 'n' });
    if (u.endsWith('/auth/verify')) {
      return res({ access_token: 'T', expires_at: new Date(Date.now() + 3600e3).toISOString(), user: { pubkey: PK } });
    }
    return res({});
  }));
  // Not only what is left at the end: no single write may hold it.
  writes = [];
  const setItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
    writes.push(`${k}=${v}`);
    setItem.call(this, k, v);
  });
});
afterEach(() => {
  root?.unmount();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('signing in with a bunker link that carries a secret', () => {
  it('works through the dialog, and nothing stored holds the secret', async () => {
    render(shared());
    await signInWithLink();
    expect(page.authState.pubkey).toBe(PK);
    await soon(() => expect(session.getSharedSession()).toEqual({ method: 'nip46', pubkey: PK, bunkerUrl: CLEAN }));
    expect(localStorage.getItem('cloistr:auth:bunkerUrl')).toBe(CLEAN);
    expect(localStorage.getItem('cloistr:auth:keys')).toContain(CLEAN);
    expect(everythingStored()).not.toContain(SECRET);
    expect(writes.join('\n')).not.toContain(SECRET);
  });

  it('works through BackendAuthProvider, and nothing stored holds the secret', async () => {
    let auth!: ReturnType<typeof useBackendAuth>;
    const Grab = () => ((auth = useBackendAuth()), null);
    render(h(BackendAuthProvider, { config: { signerUrl: SIGNER }, children: h(Grab) }));
    await soon(() => expect(auth).toBeTruthy());
    await auth.loginWithBunker(LINK);
    expect(session.getSharedSession()).toEqual({ method: 'nip46', pubkey: PK, bunkerUrl: CLEAN });
    expect(everythingStored() + writes.join('\n')).not.toContain(SECRET);
  });

  it('the stored address still connects: a reconnect does not need the secret', async () => {
    render(shared());
    await signInWithLink();
    const stored = await soon(() => session.getSharedSession()!.bunkerUrl!);
    root.unmount();
    document.body.innerHTML = '';
    render(shared());
    await soon(() => expect(page.authState.isConnected).toBe(false));
    await page.connectNip46({ bunkerUrl: stored });
    await soon(() => expect(page.authState.pubkey).toBe(PK));
  });
});

describe('a reload, with a signer that knows its clients by their key', () => {
  const PAIRING = 'cloistr:bunker:pairing';
  /** The page goes; storage and cookies stay. */
  async function reload(app = () => h(SharedAuthProvider, { signerUrl: SIGNER, children: h(Page) })) {
    root.unmount();
    document.body.innerHTML = '';
    session.__resetSignOutWatch();
    page = undefined as never;
    render(app());
    await soon(() => expect(page).toBeTruthy());
  }
  const signedIn = () => soon(() => expect([page.authState.isConnected, page.authState.pubkey]).toEqual([true, PK]));
  const signedOut = async () => {
    await new Promise((r) => setTimeout(r, 600));
    expect(page.authState.isConnected).toBe(false);
  };

  beforeEach(async () => {
    strict = true;
    render(shared());
    await signInWithLink();
    await soon(() => expect(localStorage.getItem(PAIRING)).not.toBeNull());
  });

  it('stays signed in, twice over, by the same client key and without the secret', async () => {
    await reload();
    await signedIn();
    await reload();
    await signedIn();
    expect(connects.map((c) => c.secret)).toEqual([SECRET, '', '']);
    expect(new Set(connects.map((c) => c.client)).size).toBe(1);
    expect(session.getSharedSession()).toEqual({ method: 'nip46', pubkey: PK, bunkerUrl: CLEAN });
    expect(await page.signer!.signEvent({ kind: 1, content: 'x', tags: [], created_at: 1, pubkey: PK })).toBeTruthy();
  });

  it('the client key is in this app\'s own storage only, never in a cookie', () => {
    const { clientSecretKey } = JSON.parse(localStorage.getItem(PAIRING)!);
    expect(clientSecretKey).toMatch(/^[0-9a-f]{64}$/);
    expect(getPublicKey(Uint8Array.from(clientSecretKey.match(/../g)!.map((x: string) => parseInt(x, 16))))).toBe(connects[0].client);
    expect(decodeURIComponent(document.cookie)).not.toContain(clientSecretKey);
    expect(localStorage.getItem(PAIRING)).not.toContain(SECRET);
  });

  it('signing out here deletes it', async () => {
    await endSignerSession(SIGNER);
    expect(localStorage.getItem(PAIRING)).toBeNull();
    void page.disconnect();
    await reload();
    await signedOut();
  });

  it('signed out in another app while this one was closed: deleted on opening, and not signed in', async () => {
    root.unmount();
    session.clearSharedSession();
    document.cookie = `cloistr_signed_out_at=${Date.now() + 2}; domain=.cloistr.xyz; path=/; secure`;
    await new Promise((r) => setTimeout(r, 10));
    render(null);
    await reload();
    await signedOut();
    expect(localStorage.getItem(PAIRING)).toBeNull();
    expect(connects).toHaveLength(1);
  });

  it('someone else signed in since: deleted, never used', async () => {
    document.cookie = `cloistr_auth_pubkey=${'cd'.repeat(32)}; domain=.cloistr.xyz; path=/; secure`;
    await reload();
    await signedOut();
    expect(localStorage.getItem(PAIRING)).toBeNull();
  });

  it('access taken away in the signer: signed out, forgotten, and not asked again', async () => {
    known.clear();
    await reload();
    await signedOut();
    expect(localStorage.getItem(PAIRING)).toBeNull();
    await reload();
    await signedOut();
    expect(connects, 'the sign-in and one refused restore').toHaveLength(2);
  });
});

describe('a bunker link the signer refuses', () => {
  const dialog = () => document.querySelector('.cloistr-modal')?.textContent ?? '(closed)';

  it('keeps the dialog open and says so plainly; a new link then works', async () => {
    refusal = 'unauthorized';
    render(shared());
    await submitLink();
    await soon(() => expect(dialog()).toContain('Your signer refused this link. It may be used or expired; make a new one.'));
    expect(dialog()).not.toContain('unauthorized');
    expect(page.authState.isConnected).toBe(false);
    expect(session.getSharedSession()).toBeNull();

    // Twice in a row, with the same words from the signer: still not "it worked".
    document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 300));
    expect(dialog()).toContain('Your signer refused this link');

    refusal = null;
    document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await soon(() => expect(page.authState.isConnected).toBe(true));
    await soon(() => expect(dialog()).toBe('(closed)'));
    expect(session.getSharedSession()?.pubkey).toBe(PK);
  });

  it('any other failure keeps its own words', async () => {
    refusal = 'key locked, sign in to your signer';
    render(shared());
    await submitLink();
    await soon(() => expect(dialog()).toContain('key locked'));
    expect(dialog()).not.toContain('refused this link');
  });
});

describe('a secret an older version stored', () => {
  const seed = () => {
    document.cookie = `cloistr_auth_method=nip46; domain=.cloistr.xyz; path=/; secure`;
    document.cookie = `cloistr_auth_pubkey=${PK}; domain=.cloistr.xyz; path=/; secure`;
    document.cookie = `cloistr_auth_bunker=${encodeURIComponent(LINK)}; domain=.cloistr.xyz; path=/; secure`;
    localStorage.setItem('cloistr:auth:bunkerUrl', LINK);
    localStorage.setItem('cloistr:auth:keys', JSON.stringify([{ pubkey: PK, method: 'nip46', name: 'me', bunkerUrl: LINK }]));
    localStorage.setItem('cloistr_nip46_session', JSON.stringify({ userPubkey: PK, clientSecretKey: 'kept', bunkerUrl: LINK }));
    expect(everythingStored()).toContain(SECRET);
  };

  it.each([
    ['SharedAuthProvider', shared],
    ['BackendAuthProvider', () => h(BackendAuthProvider, { config: { signerUrl: SIGNER }, children: null })],
  ])('is gone once an app with %s opens, and the rest is kept', async (_name, app) => {
    seed();
    render(app());
    await soon(() => expect(everythingStored()).not.toContain(SECRET));
    expect(session.getSharedSession()).toEqual({ method: 'nip46', pubkey: PK, bunkerUrl: CLEAN });
    expect(JSON.parse(localStorage.getItem('cloistr:auth:keys')!)).toEqual([
      { pubkey: PK, method: 'nip46', name: 'me', bunkerUrl: CLEAN },
    ]);
    expect(JSON.parse(localStorage.getItem('cloistr_nip46_session')!).clientSecretKey).toBe('kept');
  });

  it('AuthProvider on its own cleans localStorage (Vault)', async () => {
    seed();
    render(h(AuthProvider, { autoRestore: false, children: null }));
    await soon(() => expect(JSON.stringify(Object.entries(localStorage))).not.toContain(SECRET));
  });
});

describe('withoutBunkerSecret', () => {
  it.each([
    [LINK, CLEAN],
    [`bunker://${PK}?secret=${SECRET}&relay=wss://a.test&relay=wss://b.test`, `bunker://${PK}?relay=wss://a.test&relay=wss://b.test`],
    [`bunker://${PK}?SECRET=${SECRET}`, `bunker://${PK}`],
    [`bunker://${PK}?%73ecret=${SECRET}&relay=wss://a.test`, `bunker://${PK}?relay=wss://a.test`],
    [`bunker://${PK}?secret=a&secret=${SECRET}&relay=wss://a.test#secret=${SECRET}`, `bunker://${PK}?relay=wss://a.test`],
    [CLEAN, CLEAN],
    [`bunker://${PK}`, `bunker://${PK}`],
    ['', ''],
  ])('%s', (given, want) => expect(withoutBunkerSecret(given)).toBe(want));
});
