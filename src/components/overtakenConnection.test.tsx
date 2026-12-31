// @vitest-environment jsdom
/**
 * A connection that a sign-out, a newer sign-in or Cancel has overtaken: the
 * shared session is not written, and the page does not stay signed in as that
 * account either (cloistr-audit on !107).
 *
 * Real: @cloistr/auth's provider and state, SharedAuthProvider or
 * BackendAuthProvider, the page-load restore (keySwitcher), LoginModal,
 * lib/session, lib/signOut. No act(): React schedules as it does in a browser.
 * Fake: fetch, window.nostr, and the relay handshake behind a connect link.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { createElement as h, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const X = 'cd'.repeat(32); // the account signed in before
const Y = 'ab'.repeat(32); // the one signed in with now
const SIGNER = 'https://signer.cloistr.xyz';

interface Link {
  approve(pubkey: string): void;
  /** Lets getPublicKey answer; the app is connected only after that. */
  answer(): void;
  signer: { disconnect: ReturnType<typeof vi.fn> } | null;
}
const relay = vi.hoisted(() => ({ links: [] as unknown[], holdAnswers: false, introduced: [] as unknown[] }));
const links = relay.links as Link[];

vi.mock('@cloistr/auth', async (orig) => {
  const real = await orig<typeof import('@cloistr/auth')>();
  const { Nip46Error } = real;
  const startNostrConnect = (params?: object) => {
    relay.introduced.push(params);
    let approve!: (s: unknown) => void;
    let refuse!: (e: Error) => void;
    const approved = new Promise<unknown>((res, rej) => ((approve = res), (refuse = rej)));
    approved.catch(() => {});
    let answer!: () => void;
    const answered = new Promise<void>((r) => (answer = r));
    if (!relay.holdAnswers) answer();
    const link: Link = {
      signer: null,
      answer,
      approve(pubkey) {
        const signer = {
          getPublicKey: () => answered.then(() => pubkey),
          signEvent: async (e: object) => ({ ...e, id: 'id', sig: 'sig' }),
          disconnect: vi.fn(async () => {}),
        };
        link.signer = signer;
        approve(signer);
      },
    };
    relay.links.push(link);
    return {
      uri: 'nostrconnect://' + 'ef'.repeat(32) + '?secret=s',
      approved,
      cancel: () => refuse(new Nip46Error('Cancelled', 'CANCELLED')),
    };
  };
  return {
    ...real,
    startNostrConnect,
    // The same steps as the real connectViaNostrConnect, on the fake link.
    useNostrAuth: () => {
      const ctx = real.useNostrAuth();
      return {
        ...ctx,
        connectViaNostrConnect: async (params: object, onUri: (u: string, s: unknown) => void) => {
          const link = startNostrConnect(params);
          onUri(link.uri, link);
          try {
            const signer = (await link.approved) as never;
            const pubkey = await (signer as { getPublicKey(): Promise<string> }).getPublicKey();
            ctx.registerKey({ pubkey, method: 'nip46' }, signer, { activate: true });
          } catch {
            void ctx.disconnect();
          }
        },
      };
    },
  };
});
vi.mock('qrcode', () => ({ default: { toCanvas: () => Promise.resolve() }, toCanvas: () => Promise.resolve() }));
vi.mock('nostr-tools/pure', async (orig) => ({ ...(await orig<object>()), verifyEvent: () => true }));

import { useNostrAuth } from '../auth/index.js';
import { SharedAuthProvider, useSharedSession } from './SharedAuthProvider.js';
import { BackendAuthProvider, useBackendAuth } from './BackendAuthProvider.js';
import { LoginModal } from './LoginModal.js';
import * as session from '../lib/session.js';
import { endSignerSession } from '../lib/signOut.js';

declare const jsdom: { reconfigure(o: { url: string }): void };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** For what must NOT happen: time enough for it to have happened. */
const settle = () => sleep(120);
/** For what must: wait for it. */
const soon = <T,>(check: () => T) => vi.waitFor(check, { timeout: 3000, interval: 10 });

let root: Root;
let page: ReturnType<typeof useNostrAuth>;
let restore: () => Promise<boolean>;
let unreachable: boolean;
let resolving: boolean;
let openDialog: () => void;
let closed = 0;
let extension: { ask: () => Promise<string> };
let onVerify: () => void;

function Page() {
  page = useNostrAuth();
  const shared = useSharedSession();
  restore = shared.retrySignerConnect;
  unreachable = shared.signerUnreachable;
  resolving = shared.isResolving;
  const [open, setOpen] = useState(false);
  openDialog = () => setOpen(true);
  return h(LoginModal, { isOpen: open, onClose: () => { closed++; setOpen(false); }, signerUrl: SIGNER });
}

const signedInAs = () => (page.authState.isConnected && page.signer ? page.authState.pubkey : null);
const shared = () => session.getSharedSession()?.pubkey ?? null;
const modal = () => document.querySelector('.cloistr-modal') as HTMLElement;
const click = async (text: string) => {
  const b = await soon(() => {
    const found = [...(modal()?.querySelectorAll('button') ?? [])].find((e) => e.textContent?.trim() === text);
    if (!found || found.disabled) throw new Error(`no button "${text}" in: ${modal()?.textContent}`);
    return found;
  });
  b.click();
  await settle();
};
const escape = async () => {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await settle();
};
function type(id: string, v: string) {
  const el = modal().querySelector<HTMLInputElement>(`#${id}`)!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
/** The dialog, up to a connect link waiting for approval. */
async function startPasswordSignIn() {
  openDialog();
  await settle();
  await click('Sign in');
  type('lf-username', 'yan');
  type('lf-password', 'correct horse');
  await settle();
  const before = links.length;
  modal().querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await soon(() => expect(links.length, 'a connect link').toBeGreaterThan(before));
  return links[links.length - 1];
}
async function openExtension() {
  openDialog();
  await settle();
  await click('Other ways to sign in');
  await click('Browser extension');
}
/** X's restore, started and held at its connect link. */
async function startRestore() {
  const before = links.length;
  void restore().catch(() => {});
  await soon(() => expect(links.length, 'the restore opened its link').toBeGreaterThan(before));
  return links[links.length - 1];
}
const setCookie = (k: string, v: string) => {
  document.cookie = `${k}=${v}; domain=.cloistr.xyz; path=/; secure`;
};
/** What another tab's sign-out leaves in the cookies, once the signer confirmed it. */
function signOutInAnotherTab() {
  session.clearSharedSession();
  setCookie('cloistr_signed_out_at', String(Date.now()));
}
async function mount(node: ReactNode, drawn = () => expect(restore).toBeTypeOf('function')) {
  // Not the last test's page: wait for this one to have drawn itself.
  restore = undefined as never;
  root = createRoot(document.body.appendChild(document.createElement('div')));
  root.render(node);
  await soon(drawn);
  await sleep(200);
}

beforeAll(() => jsdom.reconfigure({ url: 'https://tasks.cloistr.xyz/' }));

beforeEach(async () => {
  links.length = 0;
  relay.holdAnswers = false;
  relay.introduced.length = 0;
  closed = 0;
  onVerify = () => {};
  document.cookie.split(';').forEach((c) => {
    const n = c.split('=')[0].trim();
    if (n) document.cookie = `${n}=; domain=.cloistr.xyz; path=/; max-age=0`;
  });
  localStorage.clear();
  sessionStorage.clear();
  (window as unknown as { __CLOISTR_CONFIG__: object }).__CLOISTR_CONFIG__ = {
    signerUrl: SIGNER,
    baseDomain: 'cloistr.xyz',
    environment: 'production',
  };
  extension = { ask: async () => Y };
  (window as unknown as { nostr: object }).nostr = {
    getPublicKey: () => extension.ask(),
    signEvent: async (e: object) => ({ ...e, id: 'id', sig: 'sig' }),
  };
  session.__resetSignOutWatch();
  const res = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const u = String(url);
      if (u.endsWith('/api/v1/session')) return res({ authenticated: true });
      if (u.endsWith('/users/login')) return res({ token: 'tok', user: {} });
      if (u.endsWith('/api/v1/keys')) return res([{ id: 'kx', pubkey: X, is_primary: true }]);
      if (u.endsWith('/nostrconnect/session')) return res({ success: true });
      if (u.endsWith('/auth/challenge')) return res({ challenge: 'c', nonce: 'n' });
      if (u.endsWith('/auth/verify')) {
        onVerify();
        return res({ access_token: 'T', expires_at: new Date(Date.now() + 3600e3).toISOString(), user: { pubkey: Y } });
      }
      return res({});
    }),
  );
  // Another tab, or an earlier page, left X signed in.
  setCookie('cloistr_auth_method', 'nip46');
  setCookie('cloistr_auth_pubkey', X);
});
afterEach(() => {
  root.unmount();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('SharedAuthProvider', () => {
  beforeEach(() =>
    mount(h(SharedAuthProvider, { autoConnect: false, signerUrl: SIGNER, children: h(Page) })));

  it('control: a restore with nothing in its way connects the page and keeps the session', async () => {
    (await startRestore()).approve(X);
    await settle();
    await soon(() => expect(signedInAs()).toBe(X));
    await soon(() => expect(shared()).toBe(X));
  });

  it('"Try again" shows that it is working until it ends', async () => {
    const link = await startRestore();
    await soon(() => expect(resolving).toBe(true));
    link.approve(X);
    await soon(() => expect(signedInAs()).toBe(X));
    await soon(() => expect(resolving).toBe(false));
  });

  it('"Try again" gives up after 30 s when the signer accepts and never answers; a late answer still connects', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      relay.holdAnswers = true;
      let done: boolean | undefined;
      const retry = restore().then((ok) => (done = ok));
      await soon(() => expect(links).toHaveLength(1));
      links[0].approve(X);
      await soon(() => expect(resolving).toBe(true));
      await vi.advanceTimersByTimeAsync(25_000);
      expect([resolving, unreachable, done]).toEqual([true, false, undefined]);
      await vi.advanceTimersByTimeAsync(6_000);
      await retry;
      await soon(() => expect([resolving, unreachable, done]).toEqual([false, true, false]));
      expect(signedInAs()).toBeNull();

      links[0].answer();
      await soon(() => expect(signedInAs()).toBe(X));
      await soon(() => expect(unreachable).toBe(false));
    } finally {
      vi.useRealTimers();
    }
  }, 15000);

  it('signed out in another tab while the restore ran: signed in nowhere', async () => {
    const link = await startRestore();
    signOutInAnotherTab();
    link.approve(X);
    await settle();
    expect(signedInAs()).toBeNull();
    expect(shared()).toBeNull();
    expect(link.signer!.disconnect).toHaveBeenCalled();
    expect(unreachable, 'signed out, not "cannot reach your signer"').toBe(false);
  });

  it('an app cleared the shared session while the restore ran, with no sign-out: the page is still signed in', async () => {
    const link = await startRestore();
    session.clearSharedSession();
    link.approve(X);
    await settle();
    await soon(() => expect(signedInAs()).toBe(X));
    expect(shared(), 'nothing is written back').toBeNull();
  });

  it("X's old restore finishes DURING a sign-in as Y: refused, then Y is signed in", async () => {
    const old = await startRestore();
    signOutInAnotherTab();
    const mine = await startPasswordSignIn();
    old.approve(X);
    await settle();
    expect(signedInAs()).toBeNull();
    expect(shared()).toBeNull();
    mine.approve(Y);
    await settle();
    await soon(() => expect(signedInAs()).toBe(Y));
    await soon(() => expect(shared()).toBe(Y));
    await soon(() => expect(closed).toBe(1));
  });

  it("X's old restore finishes AFTER a successful sign-in as Y: Y stays, in the cookies and on the page", async () => {
    const old = await startRestore();
    signOutInAnotherTab();
    (await startPasswordSignIn()).approve(Y);
    await settle();
    old.approve(X);
    await settle();
    await soon(() => expect(signedInAs()).toBe(Y));
    expect(page.authState.keys.map((k) => k.pubkey)).toEqual([Y]);
    expect(unreachable).toBe(false);
    await soon(() => expect(shared()).toBe(Y));
  });

  it('the same with no sign-out in between', async () => {
    const old = await startRestore();
    (await startPasswordSignIn()).approve(Y);
    await settle();
    old.approve(X);
    await settle();
    await soon(() => expect(signedInAs()).toBe(Y));
    await soon(() => expect(shared()).toBe(Y));
  });

  it("a valid restore of X lands while signing in as Y: X, then Y, and Y's session is saved", async () => {
    const old = await startRestore();
    const mine = await startPasswordSignIn();
    old.approve(X);
    await settle();
    await soon(() => expect([signedInAs(), shared()]).toEqual([X, X]));
    mine.approve(Y);
    await settle();
    await soon(() => expect([signedInAs(), shared()]).toEqual([Y, Y]));
  });

  it('another tab signed in as Y while X was restoring: this page does not become X', async () => {
    const link = await startRestore();
    setCookie('cloistr_auth_method', 'nip07');
    setCookie('cloistr_auth_pubkey', Y);
    link.approve(X);
    await settle();
    expect(signedInAs()).toBeNull();
    await soon(() => expect(shared()).toBe(Y));
  });

  it('a connect link approved, then Cancel before it finished: neither saved nor signed in', async () => {
    signOutInAnotherTab();
    relay.holdAnswers = true;
    const link = await startPasswordSignIn();
    link.approve(Y);
    await settle();
    await click('Cancel');
    link.answer();
    await settle();
    expect(signedInAs()).toBeNull();
    expect(shared()).toBeNull();
  });

  it('an extension prompt accepted after Escape: neither saved nor signed in', async () => {
    signOutInAnotherTab();
    let accept!: () => void;
    extension.ask = () => new Promise((r) => (accept = () => r(Y)));
    await openExtension();
    await escape();
    accept();
    await settle();
    expect(signedInAs()).toBeNull();
    expect(shared()).toBeNull();
  });

  it('an extension prompt given up, X restored, then the prompt accepted: X stays', async () => {
    let accept!: () => void;
    extension.ask = () => new Promise((r) => (accept = () => r(Y)));
    await openExtension();
    await escape();
    (await startRestore()).approve(X);
    await settle();
    await soon(() => expect(signedInAs()).toBe(X));
    accept();
    await settle();
    await soon(() => expect(signedInAs()).toBe(X));
    expect(page.authState.keys.map((k) => k.pubkey)).toEqual([X]);
    await soon(() => expect(shared()).toBe(X));
  });

  it('an extension prompt refused: says so, is not a sign-in, and an old restore stays refused', async () => {
    const old = await startRestore();
    signOutInAnotherTab();
    extension.ask = async () => Promise.reject(new Error('User rejected'));
    await openExtension();
    expect(closed, 'the dialog stays open').toBe(0);
    expect(modal().textContent).toMatch(/rejected/i);
    old.approve(X);
    await settle();
    expect([signedInAs(), shared()]).toEqual([null, null]);

    // Refused twice, then accepted, then Escape: the good session stays.
    await click('Browser extension');
    expect(closed).toBe(0);
    extension.ask = async () => Y;
    await click('Browser extension');
    await soon(() => expect(closed).toBe(1));
    await escape();
    await soon(() => expect([signedInAs(), shared()]).toEqual([Y, Y]));
  });

  it('sign out here, then in again: saved', async () => {
    (await startRestore()).approve(X);
    await settle();
    await endSignerSession(SIGNER);
    void page.disconnect();
    await settle();
    expect([signedInAs(), shared()]).toEqual([null, null]);
    (await startPasswordSignIn()).approve(Y);
    await settle();
    await soon(() => expect([signedInAs(), shared()]).toEqual([Y, Y]));
  });

  it("disconnecting clears this page's session, but not one another tab has started since", async () => {
    (await startRestore()).approve(X);
    await settle();
    setCookie('cloistr_auth_pubkey', Y);
    void page.disconnect();
    await settle();
    await soon(() => expect(shared()).toBe(Y));

    setCookie('cloistr_auth_pubkey', X);
    (await startRestore()).approve(X);
    await settle();
    void page.disconnect();
    await settle();
    expect(shared()).toBeNull();
  });
});

describe('BackendAuthProvider', () => {
  const app = (drawn?: () => void) =>
    mount(h(BackendAuthProvider, { config: { signerUrl: SIGNER }, children: h(Page) }), drawn);
  /** Behind the "signing you in" screen until the restore ends one way or the other. */
  const restoring = () => app(() => expect(links).toHaveLength(1));
  const pageShown = () => soon(() => expect(restore).toBeTypeOf('function'));
  const token = () => localStorage.getItem('access_token');

  it('signed out in another tab while the page-load restore ran: no token, signed in nowhere', async () => {
    await restoring();
    const link = links[0];
    signOutInAnotherTab();
    link.approve(X);
    await pageShown();
    expect([token(), shared(), signedInAs()]).toEqual([null, null, null]);
  });

  it('signed out in another tab while the server was checking: no token, signed in nowhere', async () => {
    await restoring();
    onVerify = signOutInAnotherTab;
    links[0].approve(X);
    await pageShown();
    await soon(() => expect([token(), shared(), signedInAs()]).toEqual([null, null, null]));
  });

  it('a sign-in through the dialog after a sign-out: token and shared session', async () => {
    signOutInAnotherTab();
    const base = globalThis.fetch;
    vi.stubGlobal('fetch', async (u: string, i?: RequestInit) =>
      String(u).endsWith('/api/v1/session') ? new Response('{"authenticated":false}') : base(u, i));
    await app();
    (await startPasswordSignIn()).approve(Y);
    await settle();
    await soon(() => expect(token()).toBe('T'));
    await soon(() => expect(shared()).toBe(Y));
    await soon(() => expect(signedInAs()).toBe(Y));
  });
});

// From cloistr-audit's review of !107.
describe('first approval of an app, real auth state', () => {
  let consentGiven: () => void;
  beforeEach(async () => {
    consentGiven = () => {};
    const base = globalThis.fetch as unknown as (u: string, i?: RequestInit) => Promise<Response>;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      const res = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
      if (u.endsWith('/nostrconnect/session')) {
        if (JSON.parse(String(init?.body)).consent) { consentGiven(); return res({ success: true }); }
        return res({ consent_required: true, app_id: 'a', app_name: 'Tasks' });
      }
      if (u.endsWith('/lightning/challenge')) return res({ lnurl: 'lnurl1x', k1: 'k', session_id: 's' });
      if (u.includes('/lightning/status')) return res({ success: true, status: 'ok' });
      return base(url, init);
    }));
    await mount(h(SharedAuthProvider, { autoConnect: false, signerUrl: SIGNER, children: h(Page) }));
    await endSignerSession(SIGNER);
    await settle();
  });
  async function toConsent() {
    openDialog(); await settle();
    await click('Other ways to sign in');
    const ln = [...modal().querySelectorAll('button')].find((b) => /lightning/i.test(b.textContent ?? ''))!;
    ln.click();
    await vi.waitFor(() => expect([...modal().querySelectorAll('button')].some((b) => /^approve$/i.test((b.textContent ?? '').trim()))).toBe(true), { timeout: 9000, interval: 50 });
    return links[links.length - 1];
  }
  it('approved, connection lands first: signed in and saved', async () => {
    const link = await toConsent(); consentGiven = () => link.approve(Y);
    await click('Approve'); await settle();
    await soon(() => expect([signedInAs(), shared()]).toEqual([Y, Y]));
  }, 15000);
  it('approved, dialog closes, connection lands later: signed in and saved', async () => {
    const link = await toConsent(); await click('Approve');
    expect(closed).toBe(1); expect(signedInAs()).toBeNull();
    link.approve(Y); await settle();
    await soon(() => expect([signedInAs(), shared()]).toEqual([Y, Y]));
  }, 15000);
  it('other tab signs out while the approval screen is up, then Approve: signed in nowhere', async () => {
    const link = await toConsent(); await sleep(5); signOutInAnotherTab(); consentGiven = () => link.approve(Y);
    await click('Approve'); await settle();
    expect(signedInAs()).toBeNull(); expect(shared()).toBeNull();
  }, 15000);
  it('other tab signs out after Approve, before the connection lands: signed in nowhere', async () => {
    const link = await toConsent(); await click('Approve'); signOutInAnotherTab();
    link.approve(Y); await settle();
    expect(signedInAs()).toBeNull(); expect(shared()).toBeNull();
  }, 15000);
  it('Escape on the approval screen, then the connection lands: signed in nowhere', async () => {
    const link = await toConsent(); await escape(); link.approve(Y); await settle();
    expect(signedInAs()).toBeNull(); expect(shared()).toBeNull();
  }, 15000);
  it('other tab signs in as X during approval, then Approve: the person here wins, page and cookies agree', async () => {
    const link = await toConsent(); setCookie('cloistr_auth_method', 'nip46'); setCookie('cloistr_auth_pubkey', X);
    consentGiven = () => link.approve(Y); await click('Approve'); await settle();
    await soon(() => expect([signedInAs(), shared()]).toEqual([Y, Y]));
  }, 15000);
});

describe('an app that connects without naming its sign-in', () => {
  beforeEach(() => mount(h(SharedAuthProvider, { autoConnect: false, signerUrl: SIGNER, children: h(Page) })));

  it('overtaken by a sign-out in another tab: not saved (the page itself stays connected)', async () => {
    let accept!: () => void;
    extension.ask = () => new Promise((r) => (accept = () => r(Y)));
    void page.connectNip07();
    await settle();
    signOutInAnotherTab();
    accept();
    await soon(() => expect(signedInAs()).toBe(Y));
    await settle();
    expect(shared()).toBeNull();
  });

  it('signing out and in again on the same page: signed in here, not saved for other apps', async () => {
    await page.connectNip07();
    await soon(() => expect(shared()).toBe(Y));
    await endSignerSession(SIGNER);
    void page.disconnect();
    await soon(() => expect(signedInAs()).toBeNull());
    await page.connectNip07();
    await soon(() => expect(signedInAs()).toBe(Y));
    await settle();
    expect(shared()).toBeNull();
  });

  it('a sign-out from before the page opened is not seen: the app compares signedOutAt() with its saved login', async () => {
    const savedAt = Date.now() - 1000;
    signOutInAnotherTab();
    await sleep(5);
    session.__resetSignOutWatch(); // the page opens later
    expect(session.saveSharedSession({ method: 'nip46', pubkey: X })).toBe(true);
    expect(session.signedOutAt()).toBeGreaterThan(savedAt);
  });
});

// From cloistr-audit's review of !114.
describe('"Continue signed out": a restore that still succeeds does not take the page over', () => {
  const button = (text: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === text);
  const notice = () => document.querySelector('.cloistr-signout-notice')?.textContent ?? null;
  const clock = async (ms: number) => void (await vi.advanceTimersByTimeAsync(ms));
  /** Up to the page, shown signed out while X's session is still being opened. */
  async function goOn(provider: ReactNode, waitingFor = () => expect(links).toHaveLength(1)) {
    await mount(provider, waitingFor);
    await clock(10_000);
    await soon(() => expect(button('Continue signed out')).toBeTruthy());
    button('Continue signed out')!.click();
    await soon(() => expect(page?.authState).toBeTruthy());
    await soon(() => expect(restore).toBeTypeOf('function'));
  }
  const viaShared = () => h(SharedAuthProvider, { signerUrl: SIGNER, children: h(Page) });
  const viaBackend = () => h(BackendAuthProvider, { config: { signerUrl: SIGNER }, children: h(Page) });
  const slowly = (path: string) => {
    const base = globalThis.fetch;
    let go!: () => void;
    const gone = new Promise<void>((r) => (go = r));
    let asked = 0;
    vi.stubGlobal('fetch', async (u: string, i?: RequestInit) => {
      if (String(u).endsWith(path)) {
        asked++;
        await gone;
      }
      return base(u, i);
    });
    return { go, asked: () => asked };
  };

  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true }));
  afterEach(() => vi.useRealTimers());

  it.each([
    ['SharedAuthProvider', viaShared],
    ['BackendAuthProvider', viaBackend],
  ])('%s: the page stays signed out and says who is signed in', async (_name, provider) => {
    await goOn(provider());
    links[0].approve(X);
    await soon(() => expect(notice()).toContain(`You are signed in as ${X.slice(0, 16)}`));
    expect(button('Reload')).toBeTruthy();
    await settle();
    expect(signedInAs()).toBeNull();
    expect([localStorage.getItem('access_token'), unreachable, resolving]).toEqual([null, false, false]);
    expect(shared(), 'the session itself is untouched').toBe(X);
    button('Dismiss')!.click();
    await soon(() => expect(notice()).toBeNull());
  }, 15000);

  it.each([
    ['SharedAuthProvider', viaShared],
    ['BackendAuthProvider', viaBackend],
  ])('%s: a sign-in made on that page counts, and the notice goes', async (_name, provider) => {
    await goOn(provider());
    links[0].approve(X);
    await soon(() => expect(notice()).toContain('You are signed in as'));
    (await startPasswordSignIn()).approve(Y);
    await soon(() => expect(signedInAs()).toBe(Y));
    await soon(() => expect(shared()).toBe(Y));
    await soon(() => expect(notice()).toBeNull());
  }, 15000);

  it('SharedAuthProvider: "Try again" from the app connects after all', async () => {
    await goOn(viaShared());
    links[0].approve(X);
    await soon(() => expect(notice()).toContain('You are signed in as'));
    (await startRestore()).approve(X);
    await soon(() => expect(signedInAs()).toBe(X));
    await soon(() => expect(notice()).toBeNull());
  }, 15000);

  it("BackendAuthProvider: the signer answered, the app's own server did not yet", async () => {
    const verify = slowly('/auth/verify');
    const provider = viaBackend();
    const opened = mount(provider, () => expect(links).toHaveLength(1));
    await soon(() => expect(links).toHaveLength(1));
    links[0].approve(X);
    await opened;
    await soon(() => expect(verify.asked()).toBe(1));
    await clock(10_000);
    await soon(() => expect(button('Continue signed out')).toBeTruthy());
    button('Continue signed out')!.click();
    await soon(() => expect(notice()).toContain('You are signed in as'));
    verify.go();
    await settle();
    expect([localStorage.getItem('access_token'), signedInAs(), shared()]).toEqual([null, null, X]);
  }, 15000);

  it('BackendAuthProvider: a kept token that is confirmed late', async () => {
    localStorage.setItem('access_token', 'OLD');
    localStorage.setItem('token_expiry', new Date(Date.now() + 3600e3).toISOString());
    localStorage.setItem('user_pubkey', X);
    const info = slowly('/auth/token-info');
    const base = globalThis.fetch;
    vi.stubGlobal('fetch', async (u: string, i?: RequestInit) => {
      const answer = await base(u, i);
      return String(u).endsWith('/auth/token-info') ? new Response(JSON.stringify({ user: { pubkey: X } })) : answer;
    });
    let user: unknown = 'not drawn';
    const Who = () => ((user = useBackendAuth().user), h(Page));
    await goOn(h(BackendAuthProvider, { config: { signerUrl: SIGNER }, children: h(Who) }));
    expect(info.asked()).toBe(1);
    info.go();
    await soon(() => expect(notice()).toContain('You are signed in as'));
    expect(user).toBeNull();
    expect(localStorage.getItem('access_token'), 'kept for the reload').toBe('OLD');
  }, 15000);
});

// From cloistr-audit's review of !114: the wait ends by itself after 30 s.
describe('the app shown at the limit of the wait, then the signer answers', () => {
  const notice = () => document.querySelector('.cloistr-signout-notice')?.textContent ?? null;
  /** As if the person did it. jsdom, like a browser, marks what a script dispatches as not trusted. */
  const byHand = (e: Event) => {
    const inner = (o: object) =>
      (o as Record<symbol, Record<string, unknown>>)[Object.getOwnPropertySymbols(o).find((s) => s.description === 'impl')!];
    inner(e).isTrusted = true;
    expect(e.isTrusted).toBe(true);
    (inner(document.body)._dispatch as (e: unknown) => void)(inner(e));
  };
  const key = (k: string, more = {}) => byHand(new KeyboardEvent('keydown', { key: k, bubbles: true, ...more }));
  const event = (type: string) => byHand(new Event(type, { bubbles: true }));
  let verify: Promise<void>;
  /** The shared session in the cookies. BackendAuthProvider shows the app only without one. */
  let kept: string | null;
  async function shownAtTheLimit(provider: ReactNode, onlyTheSignerKnows = false) {
    if (onlyTheSignerKnows) session.clearSharedSession();
    kept = shared();
    await mount(provider, () => expect(links).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(31_000);
    await soon(() => expect(restore).toBeTypeOf('function'));
    await settle();
  }
  const viaShared = () => h(SharedAuthProvider, { signerUrl: SIGNER, children: h(Page) });
  const viaBackend = () => h(BackendAuthProvider, { config: { signerUrl: SIGNER }, children: h(Page) });
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    verify = Promise.resolve();
    const base = globalThis.fetch;
    vi.stubGlobal('fetch', async (u: string, i?: RequestInit) => {
      if (!String(u).endsWith('/auth/verify')) return base(u, i);
      await verify;
      const expires_at = new Date(Date.now() + 3600e3).toISOString();
      return new Response(JSON.stringify({ access_token: 'TX', expires_at, user: { pubkey: X } }));
    });
  });
  afterEach(() => vi.useRealTimers());

  const providers = [
    ['SharedAuthProvider', viaShared, null],
    ['BackendAuthProvider', viaBackend, 'TX'],
  ] as const;
  const uses = [
    ['typing', () => key('a')],
    ['typing on a screen keyboard', () => event('input')],
    ['a click', () => event('click')],
    ['a paste', () => event('paste')],
  ] as const;

  it.each(providers.flatMap(([name, provider]) => uses.map(([what, use]) => [name, what, provider, use] as const)))(
    '%s, after %s: the page stays signed out and says who is signed in',
    async (_name, _what, provider, use) => {
      await shownAtTheLimit(provider(), provider === viaBackend);
      use();
      links[0].approve(X);
      await soon(() => expect(notice()).toContain('You are signed in as'));
      await settle();
      expect([signedInAs(), localStorage.getItem('access_token'), shared()]).toEqual([null, null, kept]);
    },
    15000,
  );

  it.each(providers)('%s, nothing done but looking around: signed in', async (_name, provider, token) => {
    await shownAtTheLimit(provider(), provider === viaBackend);
    for (const type of ['mousemove', 'pointermove', 'wheel', 'scroll', 'touchmove', 'focus']) event(type);
    for (const k of ['ArrowDown', 'PageDown', 'End', 'Tab', ' ', 'Shift']) key(k);
    key('c', { ctrlKey: true });
    links[0].approve(X);
    await soon(() => expect(signedInAs()).toBe(X));
    await soon(() => expect(localStorage.getItem('access_token')).toBe(token));
    expect(notice()).toBeNull();
    // Signed in: from here on using the page means nothing.
    key('a');
    await settle();
    expect([signedInAs(), notice()]).toEqual([X, null]);
  }, 15000);

  it.each(providers)("%s, only the app's own script clicks and types: signed in", async (_name, provider) => {
    await shownAtTheLimit(provider(), provider === viaBackend);
    document.body.click();
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    for (const type of ['input', 'paste', 'drop']) document.body.dispatchEvent(new Event(type, { bubbles: true }));
    links[0].approve(X);
    await soon(() => expect(signedInAs()).toBe(X));
    expect(notice()).toBeNull();
  }, 15000);

  it('BackendAuthProvider with a shared session says it could not check; a late answer signs in, unless they went on', async () => {
    const button = () => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Continue signed out');
    await mount(viaBackend(), () => expect(links).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(31_000);
    await soon(() => expect(document.body.textContent).toContain('Could not sign you in automatically'));
    event('click'); // there is nothing on this view to lose
    links[0].approve(X);
    await soon(() => expect(localStorage.getItem('access_token')).toBe('TX'));
    root.unmount();
    localStorage.clear();
    links.length = 0;

    await mount(viaBackend(), () => expect(links).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(31_000);
    await soon(() => expect(document.body.textContent).toContain('Could not sign you in automatically'));
    button()!.click();
    await soon(() => expect(restore).toBeTypeOf('function'));
    links[0].approve(X);
    await soon(() => expect(notice()).toContain('You are signed in as'));
    expect(localStorage.getItem('access_token')).toBeNull();
  }, 20000);

  it("BackendAuthProvider, used between the signer's answer and the app's own server's", async () => {
    let answer!: () => void;
    verify = new Promise((r) => (answer = r));
    await shownAtTheLimit(viaBackend(), true);
    links[0].approve(X);
    await soon(() => expect(signedInAs()).toBe(X));
    await settle();
    key('a');
    answer();
    await soon(() => expect(notice()).toContain('You are signed in as'));
    await settle();
    expect([signedInAs(), localStorage.getItem('access_token'), shared()]).toEqual([null, null, kept]);
  }, 15000);
});

describe('gate={false}: the restore is not called over while it runs', () => {
  it('through a sign-in that was tried and refused meanwhile', async () => {
    let refuse!: (e: Error) => void;
    extension.ask = () => new Promise((_res, rej) => (refuse = rej));
    let settled: boolean | undefined;
    const Watch = () => ((settled = useSharedSession().restoreSettled), h(Page));
    await mount(h(SharedAuthProvider, { signerUrl: SIGNER, gate: false, children: h(Watch) }));
    await soon(() => expect(links).toHaveLength(1));
    expect([resolving, settled]).toEqual([true, false]);

    void page.connectNip07().catch(() => {});
    await soon(() => expect(page.authState.isConnecting).toBe(true));
    await sleep(300); // the provider looks again 100 ms after such a change
    expect([resolving, settled, unreachable]).toEqual([true, false, false]);

    refuse(new Error('no'));
    await soon(() => expect(page.authState.isConnecting).toBe(false));
    await sleep(300);
    expect([resolving, settled, unreachable]).toEqual([true, false, false]);

    links[0].approve(X);
    await soon(() => expect(signedInAs()).toBe(X));
    await soon(() => expect([resolving, settled]).toEqual([false, true]));
  });
});

describe('the app introduces itself at every connect', () => {
  const tasks = { appName: 'Cloistr Tasks', appUrl: 'https://tasks.cloistr.xyz' };
  it('the restore', async () => {
    await mount(h(SharedAuthProvider, { signerUrl: SIGNER, children: h(Page) }), () => expect(links).toHaveLength(1));
    expect(relay.introduced).toEqual([tasks]);
  });
  it('the Sign In dialog', async () => {
    await mount(h(SharedAuthProvider, { signerUrl: SIGNER, autoConnect: false, children: h(Page) }));
    await startPasswordSignIn();
    expect(relay.introduced).toEqual([tasks]);
  });
});
