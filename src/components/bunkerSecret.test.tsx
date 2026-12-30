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

declare const jsdom: { reconfigure(o: { url: string }): void };

const SIGNER = 'https://signer.cloistr.xyz';
const sk = generateSecretKey();
const PK = getPublicKey(sk);
const SECRET = 'deadbeefcafe0123deadbeefcafe0123';
const CLEAN = `bunker://${PK}?relay=wss%3A%2F%2Frelay.test`;
const LINK = `${CLEAN}&secret=${SECRET}`;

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
    const result =
      req.method === 'get_public_key' ? PK
      : req.method === 'sign_event' ? JSON.stringify(finalizeEvent(JSON.parse(req.params[0]), sk))
      : 'ack';
    const reply = finalizeEvent(
      {
        kind: 24133,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['p', event.pubkey]],
        content: nip04.encrypt(sk, event.pubkey, JSON.stringify({ id: req.id, result })),
      },
      sk,
    );
    setTimeout(() => this.onmessage?.({ data: JSON.stringify(['EVENT', 's', reply]) }), 0);
  }
  close() {}
  addEventListener() {}
  removeEventListener() {}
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

async function signInWithLink() {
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
  await soon(() => expect(page.authState.isConnected).toBe(true));
}

beforeAll(() => jsdom.reconfigure({ url: 'https://tasks.cloistr.xyz/' }));
beforeEach(() => {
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
