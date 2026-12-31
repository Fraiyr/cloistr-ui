// @vitest-environment jsdom
/** One person's page becomes another's: their work is saved, and nothing of them stays. */
import { it, expect, vi, beforeAll, beforeEach, afterEach, describe } from 'vitest';
import { createElement as h, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
vi.mock('qrcode', () => ({ default: { toCanvas: () => Promise.resolve() }, toCanvas: () => Promise.resolve() }));
import { useNostrAuth } from '../auth/index.js';
import type { SignerInterface } from '../auth/index.js';
import { SharedAuthProvider } from './SharedAuthProvider.js';
import { BackendAuthProvider, useBackendAuth } from './BackendAuthProvider.js';
import { UserMenu } from './UserMenu.js';
import { useBeforeIdentityChange, type IdentityChange } from '../lib/beforeIdentityChange.js';
import * as session from '../lib/session.js';

declare const jsdom: { reconfigure(o: { url: string }): void };
const SIGNER = 'https://signer.cloistr.xyz';
const A = 'ab'.repeat(32);
const B = 'cd'.repeat(32);
const C = 'ef'.repeat(32);

let root: Root;
let auth: ReturnType<typeof useNostrAuth>;
let saved: Array<IdentityChange & { text: string }>;
let onSave: () => void | Promise<void>;
let withSaver: boolean;
/** What each run was handed, and whether it was aborted as the run began. */
let signals: AbortSignal[];
let atStart: boolean[];
let type: (text: string) => void;
/** Each time the editor ran: the text it held, and who was signed in. */
let seen: Array<[string, string | null]>;

const signerOf = (pubkey: string) =>
  ({
    getPublicKey: async () => pubkey,
    signEvent: async (e: object) => ({ ...e, id: 'i', sig: 's', pubkey }),
  }) as unknown as SignerInterface;

function Saver({ text }: { text: string }) {
  useBeforeIdentityChange(({ signal, ...change }) => {
    saved.push({ ...change, text });
    signals.push(signal);
    atStart.push(signal.aborted);
    return onSave();
  });
  return null;
}

function Editor() {
  auth = useNostrAuth();
  const [text, setText] = useState('');
  type = setText;
  const who = auth.authState.activePubkey;
  useEffect(() => {
    seen.push([text, who]);
  }, [text, who]);
  return h('div', null, h('p', { id: 'text' }, text), h(UserMenu), withSaver && h(Saver, { text }));
}

const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const text = () => document.getElementById('text')?.textContent;
const active = () => auth.authState.activePubkey;
const soon = (f: () => void) => vi.waitFor(f, { timeout: 4_000 });

function mount(node: ReturnType<typeof h>) {
  root = createRoot(document.body.appendChild(document.createElement('div')));
  root.render(node);
}
const shared = (remount?: boolean) =>
  h(SharedAuthProvider, {
    autoConnect: false,
    signerUrl: SIGNER,
    remountOnIdentityChange: remount,
    children: h(Editor),
  });

async function signIn(pubkey: string) {
  auth.registerKey({ pubkey, method: 'nip46' }, signerOf(pubkey), { activate: true });
  await soon(() => expect(active()).toBe(pubkey));
}
async function signOut() {
  await auth.disconnect();
  await soon(() => expect(active()).toBeNull());
}
/** A signed in, B known as another account, and A has typed something. */
async function open(remount?: boolean) {
  mount(shared(remount));
  await soon(() => expect(auth).toBeTruthy());
  await signIn(A);
  auth.registerKey({ pubkey: B, method: 'nip46' }, signerOf(B), { activate: false });
  await soon(() => expect(auth.authState.keys).toHaveLength(2));
  type('private words of A');
  await soon(() => expect(text()).toBe('private words of A'));
}
async function switchInMenu() {
  document.querySelector<HTMLElement>('.cloistr-user-menu-trigger')!.click();
  await soon(() => expect(document.querySelectorAll('.cloistr-user-menu-account-item').length).toBeGreaterThan(1));
  const item = document.querySelector<HTMLElement>(
    '.cloistr-user-menu-account-item:not(.cloistr-user-menu-account-item--active)',
  );
  item!.click();
}

beforeAll(() => jsdom.reconfigure({ url: 'https://pages.cloistr.xyz/' }));
beforeEach(() => {
  (window as unknown as Record<string, unknown>).__CLOISTR_CONFIG__ = {
    signerUrl: SIGNER,
    baseDomain: 'cloistr.xyz',
    environment: 'production',
  };
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  saved = [];
  signals = [];
  atStart = [];
  seen = [];
  onSave = () => {};
  withSaver = true;
  auth = undefined as never;
  session.__resetSignOutWatch();
});
afterEach(() => {
  root.unmount();
  document.body.innerHTML = '';
  localStorage.clear();
  sessionStorage.clear();
  for (const c of document.cookie.split(';')) {
    document.cookie = `${c.split('=')[0].trim()}=; domain=.cloistr.xyz; path=/; max-age=0; secure`;
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('remountOnIdentityChange', () => {
  it('a switch in the menu: the work is saved for A, and B gets a new page', async () => {
    await open(true);
    await switchInMenu();
    await soon(() => expect(active()).toBe(B));
    expect(text()).toBe('');
    expect(saved.length).toBeGreaterThan(0);
    for (const s of saved) expect(s).toEqual({ from: A, to: B, text: 'private words of A' });
  });

  it("A's page never runs with B signed in", async () => {
    await open(true);
    await switchInMenu();
    await soon(() => expect(active()).toBe(B));
    await wait();
    expect(seen).toContainEqual(['', B]);
    expect(seen.filter(([t, who]) => t !== '' && who !== A)).toEqual([]);
  });

  it('a new sign-in as someone else, with no wait before it: saved as the page goes', async () => {
    await open(true);
    await signIn(C);
    expect(text()).toBe('');
    expect(saved).toEqual([{ from: A, to: C, text: 'private words of A' }]);
  });

  it('what was typed while the switch waited is saved too', async () => {
    await open(true);
    let done!: () => void;
    onSave = () => new Promise<void>((r) => (done = r));
    await switchInMenu();
    await soon(() => expect(saved).toHaveLength(1));
    expect(active()).toBe(A);
    type('private words of A, and more');
    await soon(() => expect(text()).toContain('more'));
    done();
    await soon(() => expect(active()).toBe(B));
    expect(saved[saved.length - 1].text).toBe('private words of A, and more');
  });

  it('not on a first sign-in, nor when A signs in again; but when B follows A', async () => {
    mount(shared(true));
    await soon(() => expect(auth).toBeTruthy());
    type('typed before signing in');
    await soon(() => expect(text()).toBe('typed before signing in'));
    await signIn(A);
    expect(text()).toBe('typed before signing in');
    await signOut();
    await signIn(A);
    expect(text()).toBe('typed before signing in');
    expect(saved).toEqual([]);
    await signOut();
    await signIn(B);
    expect(text()).toBe('');
  });
});

describe('the wait for the app to save', () => {
  it.each([
    ['fails', () => Promise.reject(new Error('disk full'))],
    [
      'throws',
      () => {
        throw new Error('no');
      },
    ],
  ])('a save that %s does not keep the page with A', async (_what, how) => {
    await open(true);
    onSave = how as () => Promise<void>;
    await switchInMenu();
    await soon(() => expect(active()).toBe(B));
  });

  it('a save that never ends: the switch goes ahead after the limit', async () => {
    await open(true);
    onSave = () => new Promise(() => {});
    await switchInMenu();
    await wait(300);
    expect(active()).toBe(A);
    await soon(() => expect(active()).toBe(B));
  });

  it('the save learns that the signer goes: at the limit, before the switch; the second run at once', async () => {
    await open(true);
    onSave = () => new Promise(() => {});
    await switchInMenu();
    await soon(() => expect(signals).toHaveLength(1));
    let whoThen: string | null = 'not aborted';
    signals[0].addEventListener('abort', () => (whoThen = active()));
    await wait(300);
    expect(signals[0].aborted).toBe(false);
    await soon(() => expect(active()).toBe(B));
    expect(whoThen, 'aborted while the signer is still that of A').toBe(A);
    expect(atStart).toEqual([false, true]);
  });

  it('a save that ends in time is never told to stop', async () => {
    await open(true);
    await switchInMenu();
    await soon(() => expect(active()).toBe(B));
    expect([signals[0].aborted, atStart]).toEqual([false, [false, true]]);
  });

  it.each([true, false])('someone else signs in during the wait (remount: %s): the save under way learns it', async (remount) => {
    await open(remount);
    onSave = () => new Promise(() => {});
    await switchInMenu();
    await soon(() => expect(signals).toHaveLength(1));
    await signIn(C);
    await soon(() => expect(signals.length).toBeGreaterThan(1));
    expect([signals[0].aborted, atStart[1]]).toEqual([true, true]);
  });

  it('signed out while it waited: B is not signed in after all', async () => {
    await open(true);
    let done!: () => void;
    onSave = () => new Promise<void>((r) => (done = r));
    await switchInMenu();
    await soon(() => expect(saved).toHaveLength(1));
    await signOut();
    done();
    await wait(50);
    expect(active()).toBeNull();
  });

  it('a switch made in another tab waits too, and asks the app once', async () => {
    await open(true);
    let done!: () => void;
    onSave = () => new Promise<void>((r) => (done = r));
    session.setActivePubkeyCookie(B);
    for (let i = 0; i < 3; i++) {
      window.dispatchEvent(new Event('focus'));
      await wait(5);
    }
    expect(saved).toHaveLength(1);
    expect(active()).toBe(A);
    done();
    await soon(() => expect(active()).toBe(B));
    expect(text()).toBe('');
  });
});

it('off by default: the page stays as it is, and the app can still save', async () => {
  await open();
  await switchInMenu();
  await soon(() => expect(active()).toBe(B));
  expect(text()).toBe('private words of A');
  expect(saved[0]).toEqual({ from: A, to: B, text: 'private words of A' });
});

it('no saver: the switch does not wait', async () => {
  withSaver = false;
  await open(true);
  await switchInMenu();
  await wait(50);
  expect(active()).toBe(B);
  expect(text()).toBe('');
});

it('BackendAuthProvider: by the person of its own token', async () => {
  const first = new Uint8Array(32).fill(1);
  const second = new Uint8Array(32).fill(2);
  let who = first;
  (window as unknown as Record<string, unknown>).nostr = {
    getPublicKey: async () => getPublicKey(who),
    signEvent: async (e: Parameters<typeof finalizeEvent>[0]) => finalizeEvent({ ...e }, who),
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (String(url).endsWith('/auth/challenge')) return new Response('{"challenge":"c","nonce":"n"}');
      if (!String(url).endsWith('/auth/verify')) return new Response('{}', { status: 401 });
      return new Response(
        JSON.stringify({
          access_token: `the-token-of-${getPublicKey(who)}`,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          user: { pubkey: getPublicKey(who) },
        }),
      );
    }),
  );
  let backend!: ReturnType<typeof useBackendAuth>;
  const Mail = () => ((backend = useBackendAuth()), h(Editor));
  mount(
    h(BackendAuthProvider, { config: { signerUrl: SIGNER }, remountOnIdentityChange: true, children: h(Mail) }),
  );
  await soon(() => expect(backend).toBeTruthy());
  await backend.loginWithExtension();
  await soon(() => expect(backend.isAuthenticated()).toBe(true));
  type('mail of the first');
  await soon(() => expect(text()).toBe('mail of the first'));
  who = second;
  await backend.loginWithExtension();
  await soon(() => expect(backend.user?.pubkey).toBe(getPublicKey(second)));
  expect(text()).toBe('');
  expect(saved[saved.length - 1]).toEqual({
    from: getPublicKey(first),
    to: getPublicKey(second),
    text: 'mail of the first',
  });
});
