// @vitest-environment jsdom
/**
 * Two pages on two hosts: this one on tasks.cloistr.xyz, the other a second
 * window on mail.cloistr.xyz. They share a cookie jar and nothing else, and the
 * other page runs its own copy of the library, as in a browser.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { createElement as h, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { JSDOM, type CookieJar } from 'jsdom';
import { finalizeEvent, getPublicKey, type EventTemplate } from 'nostr-tools/pure';

vi.mock('qrcode', () => ({ default: { toCanvas: () => Promise.resolve() }, toCanvas: () => Promise.resolve() }));

import { useNostrAuth } from '../auth/index.js';
import { SharedAuthProvider } from './SharedAuthProvider.js';
import { BackendAuthProvider, useBackendAuth } from './BackendAuthProvider.js';
import { UserMenu } from './UserMenu.js';
import { __forgetSignerKeys, noteSignerKeys } from '../lib/signerReauth.js';
import * as session from '../lib/session.js';
import { claimConnection } from '../lib/connectionOrigin.js';
import { onSignedOutElsewhere } from '../lib/signedOutElsewhere.js';

declare const jsdom: { reconfigure(o: { url: string }): void; cookieJar: CookieJar };

const SIGNER = 'https://signer.cloistr.xyz';
const X = 'cd'.repeat(32);
/** Y signs in with an extension, and @cloistr/auth 2 checks what it signed. */
const KEY_OF_Y = new Uint8Array(32).fill(7);
const Y = getPublicKey(KEY_OF_Y);
const here = document;
let other: JSDOM;
let root: Root;
let page: ReturnType<typeof useNostrAuth>;
let auth: ReturnType<typeof useBackendAuth>;
let fetched: string[];
let cookieChange: EventTarget;
/** The keys of whoever is signed in to the signer in this browser. */
let signerKeys: string[] | 'fails' | null;

/** Run something in the other window, with its own copy of the library. */
async function elsewhere(run: (lib: { session: typeof session; signOut: typeof import('../lib/signOut.js') }) => void) {
  vi.resetModules();
  const lib = { session: await import('../lib/session.js'), signOut: await import('../lib/signOut.js') };
  vi.stubGlobal('document', other.window.document);
  try {
    run(lib);
  } finally {
    vi.stubGlobal('document', here);
  }
}
const signOutElsewhere = () => elsewhere(({ signOut }) => void signOut.endSignerSession(SIGNER));
const signInElsewhere = (pubkey: string) =>
  elsewhere(({ session: s }) =>
    void s.saveSharedSession({ method: 'nip07', pubkey }, { signIn: s.beginSignIn() }));

const soon = <T,>(check: () => T, timeout = 1500) => vi.waitFor(check, { timeout, interval: 10 });
const signedInAs = () => (page.authState.isConnected ? page.authState.pubkey : null);
const Page = () => ((page = useNostrAuth()), h('p', null, page.authState.isConnected ? 'private data' : 'signed out'));
const Backend = () => ((page = useNostrAuth()), (auth = useBackendAuth()), h('p', null, auth.isAuthenticated() ? 'private data' : 'signed out'));
const Menu = () => h(UserMenu, { signerUrl: SIGNER });
const MailMenu = () => {
  const { user, logout } = useBackendAuth();
  return h(UserMenu, { signerUrl: SIGNER, pubkey: user?.pubkey, onLogout: logout });
};
async function menuSignOut() {
  (await soon(() => here.querySelector<HTMLElement>('.cloistr-user-menu button') ?? expect.fail('no menu'))).click();
  (await soon(() => [...here.querySelectorAll<HTMLElement>('button')].find((b) => /^Sign out$/i.test(b.textContent!.trim())) ?? expect.fail('no Sign out'))).click();
}
const shows = () => here.body.textContent;
function render(node: ReactNode) {
  root = createRoot(here.body.appendChild(here.createElement('div')));
  root.render(node);
}
const look = () => window.dispatchEvent(new Event('focus'));

beforeAll(() => jsdom.reconfigure({ url: 'https://tasks.cloistr.xyz/' }));
beforeEach(() => {
  page = auth = undefined as never;
  other = new JSDOM('', { url: 'https://mail.cloistr.xyz/', cookieJar: jsdom.cookieJar });
  here.cookie.split(';').forEach((c) => {
    const n = c.split('=')[0].trim();
    if (n) here.cookie = `${n}=; domain=.cloistr.xyz; path=/; max-age=0`;
  });
  localStorage.clear();
  sessionStorage.clear();
  const w = window as unknown as Record<string, unknown>;
  w.__CLOISTR_CONFIG__ = { signerUrl: SIGNER, baseDomain: 'cloistr.xyz', environment: 'production' };
  w.nostr = { getPublicKey: async () => Y, signEvent: async (e: EventTemplate) => finalizeEvent({ ...e }, KEY_OF_Y) };
  cookieChange = new EventTarget();
  delete w.cookieStore;
  session.__resetSignOutWatch();
  fetched = [];
  signerKeys = null;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const u = String(url);
    fetched.push(u);
    const res = (b: unknown) => new Response(JSON.stringify(b));
    if (signerKeys === 'fails' && u.startsWith(`${SIGNER}/api/v1/`)) return new Response('', { status: 503 });
    if (u.endsWith('/api/v1/session')) return res({ authenticated: !!signerKeys });
    if (u.endsWith('/api/v1/keys')) return res((signerKeys as string[]).map((pubkey, i) => ({ id: `k${i}`, pubkey, name: `key ${i}` })));
    if (u.endsWith('/auth/challenge')) return res({ challenge: 'c', nonce: 'n' });
    if (u.endsWith('/auth/token-info')) return res({ user: { pubkey: Y } });
    if (u.endsWith('/auth/verify')) {
      return res({ access_token: 'TOKEN-OF-Y-0123456789', expires_at: new Date(Date.now() + 3600e3).toISOString(), user: { pubkey: Y } });
    }
    return res({});
  }));
});
afterEach(() => {
  root?.unmount();
  here.body.innerHTML = '';
  other.window.close();
  vi.unstubAllGlobals();
});

const logouts = () => fetched.filter((u) => u.includes('/session/logout')).length;

describe('an open page, SharedAuthProvider', () => {
  beforeEach(async () => {
    render(h(SharedAuthProvider, { autoConnect: false, signerUrl: SIGNER, children: h(Page) }));
    await soon(() => expect(page).toBeTruthy());
    const attempt = session.beginSignIn();
    claimConnection(attempt, { method: 'nip07' });
    await page.connectNip07();
    attempt.done();
    await soon(() => expect([signedInAs(), session.getSharedSession()?.pubkey]).toEqual([Y, Y]));
    await new Promise((r) => setTimeout(r, 5));
  });

  it('control: the two pages see the same cookies, and looking changes nothing', async () => {
    expect(other.window.document.cookie).toContain(Y);
    look();
    await new Promise((r) => setTimeout(r, 100));
    expect(signedInAs()).toBe(Y);
  });

  it('signed out on the other host: signs out when the tab gets focus, asks the signer nothing, keeps a draft', async () => {
    sessionStorage.setItem('draft', 'Dear Bob');
    await signOutElsewhere();
    look();
    await soon(() => expect(shows()).toBe('signed out'));
    expect(logouts(), 'only the other page asked').toBe(1);
    expect(sessionStorage.getItem('draft')).toBe('Dear Bob');
  });

  it('without focus or a click, within a few seconds', async () => {
    await signOutElsewhere();
    await soon(() => expect(shows()).toBe('signed out'), 6500);
  }, 10_000);

  it('at once where the browser reports cookie changes', async () => {
    root.unmount();
    (window as unknown as Record<string, unknown>).cookieStore = cookieChange;
    render(h(SharedAuthProvider, { autoConnect: false, signerUrl: SIGNER, children: h(Page) }));
    await soon(() => expect(signedInAs()).toBeNull());
    await page.connectNip07();
    await soon(() => expect(signedInAs()).toBe(Y));
    await new Promise((r) => setTimeout(r, 5));
    await signOutElsewhere();
    cookieChange.dispatchEvent(new Event('change'));
    await soon(() => expect(shows()).toBe('signed out'), 300);
  });

  it('someone else signed in on the other host: signs out here, and leaves their session alone', async () => {
    await signInElsewhere(X);
    look();
    await soon(() => expect(shows()).toBe('signed out'));
    expect(session.getSharedSession()?.pubkey).toBe(X);
  });

  it("the person's own other key, which this page did not know: stays, and now knows it", async () => {
    signerKeys = [Y, X];
    expect(page.authState.keys.map((k) => k.pubkey)).toEqual([Y]);
    await signInElsewhere(X);
    look();
    await soon(() => expect(page.authState.keys.map((k) => k.pubkey)).toEqual([Y, X]));
    expect(signedInAs()).toBe(Y);
    look();
    await new Promise((r) => setTimeout(r, 100));
    expect(shows()).toBe('private data');
    // A sign-out still counts afterwards.
    await signOutElsewhere();
    look();
    await soon(() => expect(shows()).toBe('signed out'));
  });

  it.each([
    ['the signer knows only the new one', [X]],
    ['the signer cannot say', 'fails'],
  ])('another key, and %s: signs out', async (_what, keys) => {
    signerKeys = keys as string[] | 'fails';
    await signInElsewhere(X);
    look();
    await soon(() => expect(shows()).toBe('signed out'));
  });

  it('the same person signs in again on the other host: nothing happens here', async () => {
    await signInElsewhere(Y);
    look();
    await new Promise((r) => setTimeout(r, 100));
    expect(signedInAs()).toBe(Y);
  });

  it('the shared session only disappearing is not a sign-out', async () => {
    await elsewhere(({ session: s }) => s.clearSharedSession());
    look();
    await new Promise((r) => setTimeout(r, 100));
    expect(signedInAs()).toBe(Y);
  });

  it('signing in here again afterwards works, and stays', async () => {
    await signOutElsewhere();
    look();
    await soon(() => expect(signedInAs()).toBeNull());
    const attempt = session.beginSignIn();
    claimConnection(attempt, { method: 'nip07' });
    await page.connectNip07();
    attempt.done();
    await soon(() => expect(session.getSharedSession()?.pubkey).toBe(Y));
    look();
    await new Promise((r) => setTimeout(r, 100));
    expect(signedInAs()).toBe(Y);
  });
});

describe('BackendAuthProvider', () => {
  const app = () => h(BackendAuthProvider, { config: { signerUrl: SIGNER }, children: h(Backend) });
  beforeEach(async () => {
    render(app());
    await soon(() => expect(auth).toBeTruthy());
    await auth.loginWithExtension();
    await soon(() => expect(shows()).toBe('private data'));
    await new Promise((r) => setTimeout(r, 5));
  });

  it('open while the person signs out on the other host: token gone, page signed out', async () => {
    await signOutElsewhere();
    look();
    await soon(() => expect(shows()).toBe('signed out'));
    expect(localStorage.getItem('access_token')).toBeNull();
    expect(logouts()).toBe(1);
  });

  it('open while someone else signs in on the other host: token gone, and not signed in again', async () => {
    await signInElsewhere(X);
    look();
    await soon(() => expect(shows()).toBe('signed out'));
    await new Promise((r) => setTimeout(r, 200));
    expect(shows()).toBe('signed out');
    expect(localStorage.getItem('access_token')).toBeNull();
    expect(session.getSharedSession()?.pubkey).toBe(X);
  });

  it.each([['open again by its token alone', false], ['closed meanwhile', true]])(
    'someone else signed in, the page %s: token gone',
    async (_what, whileClosed) => {
      root.unmount();
      here.body.innerHTML = '';
      session.__resetSignOutWatch();
      if (whileClosed) await signInElsewhere(X);
      render(app());
      if (!whileClosed) {
        await soon(() => expect(shows()).toBe('private data'));
        expect(page.authState.isConnected).toBe(false);
        await signInElsewhere(X);
        look();
      }
      await soon(() => expect(localStorage.getItem('access_token')).toBeNull());
      await soon(() => expect(shows()).toBe('signed out'));
    },
  );

  it("the person's own other key: the mailbox stays open, with and without a connection", async () => {
    signerKeys = [Y, X];
    await signInElsewhere(X);
    look();
    await new Promise((r) => setTimeout(r, 200));
    expect(shows()).toBe('private data');
    root.unmount();
    here.body.innerHTML = '';
    render(app());
    await new Promise((r) => setTimeout(r, 300));
    expect(localStorage.getItem('access_token')).not.toBeNull();
  });

  it('closed while the person signs out on the other host: the saved token is not used', async () => {
    root.unmount();
    here.body.innerHTML = '';
    await signOutElsewhere();
    session.__resetSignOutWatch();
    fetched = [];
    render(app());
    await soon(() => expect(shows()).toBe('signed out'));
    expect(localStorage.getItem('access_token')).toBeNull();
    expect(fetched.some((u) => u.endsWith('/auth/token-info')), 'the server was not asked with it').toBe(false);
  });

  it('a reload with nobody signed out stays signed in, also with a token saved by the app itself', async () => {
    here.cookie = `cloistr_signed_out_at=${Date.now() - 60_000}; domain=.cloistr.xyz; path=/; secure`;
    localStorage.setItem('access_token', 'SAVED-BY-THE-APP-ITSELF');
    root.unmount();
    here.body.innerHTML = '';
    render(app());
    await soon(() => expect(shows()).toBe('private data'));
    look();
    await new Promise((r) => setTimeout(r, 100));
    expect(shows()).toBe('private data');
  });
});

it('onSignedOutElsewhere: an app with its own token, open and closed', async () => {
  const out = vi.fn();
  let savedAt: number | null = Date.now();
  await new Promise((r) => setTimeout(r, 5));
  const stop = onSignedOutElsewhere(() => savedAt, out);
  look();
  expect(out).not.toHaveBeenCalled();
  await signOutElsewhere();
  look();
  expect(out).toHaveBeenCalledTimes(1);
  stop();
  onSignedOutElsewhere(() => savedAt, out)(); // opened later
  expect(out).toHaveBeenCalledTimes(2);
  savedAt = null;
  onSignedOutElsewhere(() => savedAt, out)(); // nobody signed in
  expect(out).toHaveBeenCalledTimes(2);
});

// From cloistr-audit's review of !110.
describe('two tabs of the SAME app: letting go in one must not undo a sign-in made in the other', () => {
  const app = () => h(BackendAuthProvider, { config: { signerUrl: SIGNER }, children: h(Backend) });
  /** What the second tab of this app stores when its sign-in ends. */
  const otherTabSignsIn = (pubkey: string) => {
    localStorage.setItem('token_signed_in', JSON.stringify({ mark: 'OTHER-TABS-TOKEN'.slice(-16), at: Date.now() }));
    localStorage.setItem('access_token', 'OTHER-TABS-TOKEN');
    localStorage.setItem('token_expiry', new Date(Date.now() + 3600e3).toISOString());
    localStorage.setItem('user_pubkey', pubkey);
  };
  beforeEach(async () => {
    render(app());
    await soon(() => expect(auth).toBeTruthy());
    await auth.loginWithExtension();
    await soon(() => expect(shows()).toBe('private data'));
    await new Promise((r) => setTimeout(r, 5));
  });

  it('someone else signs in to Mail in the second tab: their token stays', async () => {
    await signInElsewhere(X);
    otherTabSignsIn(X);
    look();
    await new Promise((r) => setTimeout(r, 400));
    expect(localStorage.getItem('access_token')).toBe('OTHER-TABS-TOKEN');
  });

  it('the person signs out and in again in the second tab: the new token stays', async () => {
    await signOutElsewhere();
    await new Promise((r) => setTimeout(r, 5));
    await signInElsewhere(Y);
    otherTabSignsIn(Y);
    look();
    await new Promise((r) => setTimeout(r, 400));
    expect(localStorage.getItem('access_token')).toBe('OTHER-TABS-TOKEN');
  });

  it('the same with a bunker link: the new pairing stays', async () => {
    await signOutElsewhere();
    await new Promise((r) => setTimeout(r, 5));
    await signInElsewhere(Y);
    localStorage.setItem('cloistr:bunker:pairing', JSON.stringify({ address: 'bunker://x', pubkey: Y, clientSecretKey: 'k', savedAt: Date.now() }));
    look();
    await new Promise((r) => setTimeout(r, 400));
    expect(localStorage.getItem('cloistr:bunker:pairing')).not.toBeNull();
  });
});

describe('letting go for someone else must not leave the first person behind (from cloistr-audit)', () => {
  const app = () => h(BackendAuthProvider, { config: { signerUrl: SIGNER }, children: h(Backend) });
  beforeEach(async () => {
    render(app());
    await soon(() => expect(auth).toBeTruthy());
    await auth.loginWithExtension();
    await soon(() => expect(shows()).toBe('private data'));
    await new Promise((r) => setTimeout(r, 5));
  });
  const reopen = async () => {
    root.unmount();
    here.body.innerHTML = '';
    auth = undefined as never;
    render(app());
    let seen = false;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 10));
      if (shows() === 'private data') seen = true;
    }
    return seen;
  };
  it('control: own token, X signs in on another app: token gone, reopening shows nothing', async () => {
    await signInElsewhere(X);
    look();
    await soon(() => expect(shows()).toBe('signed out'));
    expect(localStorage.getItem('access_token')).toBeNull();
    expect(await reopen()).toBe(false);
  });
  it('the same after a second tab renewed the token of the first person', async () => {
    const old = JSON.parse(localStorage.getItem('token_signed_in')!);
    localStorage.setItem('token_signed_in', JSON.stringify({ mark: 'RENEWED-TOKEN-OF-Y-99'.slice(-16), at: old.at }));
    localStorage.setItem('access_token', 'RENEWED-TOKEN-OF-Y-99');
    await signInElsewhere(X);
    look();
    await soon(() => expect(shows()).toBe('signed out'));
    expect.soft(localStorage.getItem('access_token')).toBeNull();
    expect(await reopen()).toBe(false);
  });
  it('signed out elsewhere after a second tab renewed it: token gone', async () => {
    const old = JSON.parse(localStorage.getItem('token_signed_in')!);
    localStorage.setItem('token_signed_in', JSON.stringify({ mark: 'RENEWED-TOKEN-OF-Y-99'.slice(-16), at: old.at }));
    localStorage.setItem('access_token', 'RENEWED-TOKEN-OF-Y-99');
    await signOutElsewhere();
    look();
    await soon(() => expect(shows()).toBe('signed out'));
    expect(localStorage.getItem('access_token')).toBeNull();
  });
});

// From cloistr-audit's review of !115: Y's page is still open, X has signed in since.
describe('signing out on a page left open does not sign the next person out', () => {
  const app = () => h(BackendAuthProvider, { config: { signerUrl: SIGNER }, children: h(Backend) });
  /** X signs in on the other host and leaves that app open. */
  async function xSignsInElsewhere() {
    let stillSignedIn!: () => boolean;
    await elsewhere(({ session: s }) => {
      s.saveSharedSession({ method: 'nip46', pubkey: X }, { signIn: s.beginSignIn() });
      stillSignedIn = s.watchForSignOut();
    });
    return () => stillSignedIn() && session.getSharedSession()?.pubkey === X && !session.isSignedOut();
  }
  const answers409 = () => {
    const base = globalThis.fetch;
    vi.stubGlobal('fetch', async (u: string, i?: RequestInit) =>
      String(u).includes('/session/logout')
        ? (fetched.push(String(u)), new Response(JSON.stringify({ code: 'account_mismatch' }), { status: 409 }))
        : base(u, i));
  };
  beforeEach(answers409);

  it.each(['the app', 'the user menu'])('BackendAuthProvider, from %s', async (from) => {
    render(h(BackendAuthProvider, {
      config: { signerUrl: SIGNER },
      children: [h(Backend, { key: 'p' }), h(MailMenu, { key: 'm' })],
    }));
    await soon(() => expect(auth).toBeTruthy());
    await auth.loginWithExtension();
    await soon(() => expect(shows()).toContain('private data'));
    const xIsSignedIn = await xSignsInElsewhere();
    if (from === 'the app') auth.logout();
    else await menuSignOut();
    await soon(() => expect(shows()).toContain('signed out'));
    expect(localStorage.getItem('access_token')).toBeNull();
    expect(fetched.filter((u) => u.includes('/session/logout'))).toEqual([expect.stringContaining(`account=${Y}`)]);
    expect(xIsSignedIn()).toBe(true);
  });

  it('BackendAuthProvider: the token X got in a second tab of the same app stays', async () => {
    render(app());
    await soon(() => expect(auth).toBeTruthy());
    await auth.loginWithExtension();
    await soon(() => expect(shows()).toBe('private data'));
    const xIsSignedIn = await xSignsInElsewhere();
    localStorage.setItem('access_token', 'TOKEN-OF-X');
    localStorage.setItem('user_pubkey', X);
    localStorage.setItem('cloistr:bunker:pairing', 'of X');
    auth.logout();
    await soon(() => expect(shows()).toBe('signed out'));
    expect([localStorage.getItem('access_token'), localStorage.getItem('cloistr:bunker:pairing')]).toEqual(['TOKEN-OF-X', 'of X']);
    expect(xIsSignedIn()).toBe(true);
  });

  it('SharedAuthProvider, from the user menu', async () => {
    render(h(SharedAuthProvider, { autoConnect: false, signerUrl: SIGNER, children: [h(Page, { key: 'p' }), h(Menu, { key: 'm' })] }));
    await soon(() => expect(page).toBeTruthy());
    const attempt = session.beginSignIn();
    claimConnection(attempt, { method: 'nip07' });
    await page.connectNip07();
    attempt.done();
    await soon(() => expect(session.getSharedSession()?.pubkey).toBe(Y));
    const xIsSignedIn = await xSignsInElsewhere();
    await menuSignOut();
    await soon(() => expect(signedInAs()).toBeNull());
    expect(xIsSignedIn()).toBe(true);
  });
});

describe('a sign-in names the address it is posted to', () => {
  afterEach(() => jsdom.reconfigure({ url: 'https://tasks.cloistr.xyz/' }));
  it.each([
    ['the default', 'https://tasks.cloistr.xyz/some/page?x=1#y', {}, 'https://tasks.cloistr.xyz/api/auth/verify'],
    ['behind a path', 'https://tasks.cloistr.xyz/', { apiBase: '/api/v1' }, 'https://tasks.cloistr.xyz/api/v1/auth/verify'],
    ['staging', 'https://tasks.staging.cloistr.xyz/', {}, 'https://tasks.staging.cloistr.xyz/api/auth/verify'],
    ['another port', 'http://localhost:5173/', {}, 'http://localhost:5173/api/auth/verify'],
    ['a server on another host', 'https://tasks.cloistr.xyz/', { apiBase: 'https://API.example.org:443/v1' }, 'https://api.example.org/v1/auth/verify'],
    ['a closing slash', 'https://tasks.cloistr.xyz/', { verifyEndpoint: '/auth/verify/' }, 'https://tasks.cloistr.xyz/api/auth/verify/'],
  ])('%s', async (_what, at, config, address) => {
    jsdom.reconfigure({ url: at });
    render(h(BackendAuthProvider, { config: { signerUrl: SIGNER, ...config }, children: h(Backend) }));
    await soon(() => expect(auth).toBeTruthy());
    const posts: Array<{ url: string; tags: string[][] }> = [];
    const base = globalThis.fetch;
    vi.stubGlobal('fetch', async (u: string, i?: RequestInit) => {
      if (i?.method !== 'POST' || !String(u).includes('/auth/verify')) return base(u, i);
      // Resolved by the browser's own rule for a request, not by our code.
      const a = here.createElement('a');
      a.href = String(u);
      posts.push({ url: a.href, tags: JSON.parse(String(i.body)).signedEvent.tags });
      return base('/auth/verify', i);
    });
    await auth.loginWithExtension();
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe(address);
    expect(posts[0].tags).toEqual([['u', address], ['method', 'POST'], ['challenge', 'c'], ['nonce', 'n']]);
  });
});

// From cloistr-tooling: Y's session lapsed, and X signed in on the signer's own
// page. That writes no shared cookie, so they still name Y.
describe("the signer's session is somebody else's, and the shared one still names Y", () => {
  const notice = () => here.querySelector('.cloistr-signout-notice')?.textContent ?? null;
  const asked = () => fetched.filter((u) => u.endsWith('/api/v1/session')).length;
  let holder: string | null;
  const providers = [
    ['SharedAuthProvider', () => h(SharedAuthProvider, { autoConnect: false, signerUrl: SIGNER, children: h(Page) })],
    ['BackendAuthProvider', () => h(BackendAuthProvider, { config: { signerUrl: SIGNER }, children: h(Backend) })],
  ] as const;
  async function open(provider: () => ReactNode, method: 'nip46' | 'nip07' = 'nip46') {
    page = auth = undefined as never;
    render(provider());
    await soon(() => expect(page).toBeTruthy());
    if (auth) await auth.loginWithExtension();
    else {
      const attempt = session.beginSignIn();
      claimConnection(attempt, { method: 'nip07' });
      await page.connectNip07();
      attempt.done();
    }
    await soon(() => expect(shows()).toContain('private data'));
    // As a sign-in through the Cloistr signer leaves it.
    session.saveSharedSession({ method, pubkey: Y }, { signIn: session.beginSignIn() });
    await new Promise((r) => setTimeout(r, 5));
    fetched = [];
    // And now X signs in on the signer's own page.
    holder = X;
    signerKeys = [X];
  }
  beforeEach(() => {
    __forgetSignerKeys();
    noteSignerKeys([{ id: 'k', pubkey: Y }]);
    holder = signerKeys = null;
    const base = globalThis.fetch;
    vi.stubGlobal('fetch', async (u: string, i?: RequestInit) => {
      const answer = await base(u, i);
      return String(u).endsWith('/api/v1/session') && holder
        ? new Response(JSON.stringify({ authenticated: true, pubkey: holder }))
        : answer;
    });
  });
  const stays = async () => {
    look();
    await new Promise((r) => setTimeout(r, 200));
    expect(shows()).toContain('private data');
    expect(notice()).toBeNull();
  };

  it.each(providers)('%s: coming back to the page signs it out and says who is signed in', async (_name, provider) => {
    await open(provider);
    look();
    await soon(() => expect(shows()).toContain('signed out'));
    await soon(() => expect(notice()).toMatch(/You are signed in as .*Reload/));
    expect(localStorage.getItem('access_token')).toBeNull();
    expect(logouts(), "X's session is left alone").toBe(0);
  });

  it.each(providers)("%s: another key of Y's own that the page does not know: stays", async (_name, provider) => {
    await open(provider);
    signerKeys = [X, Y];
    await stays();
  });

  it('the signer says nobody, or does not answer: stays', async () => {
    await open(providers[0][1]);
    holder = null;
    signerKeys = null;
    await stays();
    signerKeys = 'fails';
    await stays();
  });

  it('signed in with an extension: the signer is not asked', async () => {
    await open(providers[0][1], 'nip07');
    await stays();
    expect(asked()).toBe(0);
  });

  it('through a signer of their own, which the shared session does not tell: not asked', async () => {
    __forgetSignerKeys();
    await open(providers[0][1]);
    await stays();
    expect(asked()).toBe(0);
  });

  it('asked at most once in five seconds', async () => {
    await open(providers[0][1]);
    holder = Y;
    for (let i = 0; i < 5; i++) await stays();
    expect(asked()).toBe(1);
  });
});
