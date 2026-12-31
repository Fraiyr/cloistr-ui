// @vitest-environment jsdom
/**
 * The next opening of the Sign In dialog may be another person's. It starts on
 * the first screen with nothing in it, whichever way in was used and however it
 * was closed.
 */
import { it, expect, vi, beforeAll, beforeEach, afterEach, describe } from 'vitest';
import { createElement as h, act, useEffect, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const PK = 'ab'.repeat(32);
const OTHER = 'cd'.repeat(32);
const LINK = 'bunker://' + '12'.repeat(32) + '?relay=wss%3A%2F%2Frelay.test&secret=s3cret';
const URI = 'nostrconnect://' + 'ef'.repeat(32) + '?relay=wss%3A%2F%2Frelay.test&secret=s3cret';

type State = Record<string, unknown> & { isConnected: boolean; pubkey: string | null; error: string | null };
const off: State = { isConnecting: false, isConnected: false, pubkey: null, activePubkey: null, method: null, keys: [], error: null };
const store = vi.hoisted(() => ({ state: null as never as Record<string, unknown>, listeners: new Set<() => void>() }));
const setAuth = (patch: Partial<State>) => {
  store.state = { ...store.state, ...patch };
  store.listeners.forEach((l) => l());
};
let approve: () => void;
/** What the extension or bunker link does: sign in, or fail with this message. */
let direct: string | null;

vi.mock('../auth/index.js', () => ({
  useNostrAuth: () => ({
    authState: useSyncExternalStore((l) => (store.listeners.add(l), () => store.listeners.delete(l)), () => store.state),
    connectNip07: async () => connectNow('nip07'),
    connectNip46: async () => connectNow('nip46'),
    connectViaNostrConnect: async (_p: unknown, onUri: (uri: string, s: unknown) => void) => {
      let fail!: (e: Error) => void;
      const approved = new Promise<void>((res, rej) => ((approve = res), (fail = rej)));
      approved.catch(() => {});
      onUri(URI, { approved, cancel: () => fail(new Error('Cancelled')) });
      await approved.then(() => connectNow('nip46'), (e: Error) => setAuth({ error: e.message }));
    },
  }),
  useAuthHelpers: () => ({ isNip07Available: true }),
  isValidBunkerUrl: (u: string) => u.startsWith('bunker://'),
}));
const connectNow = (method: string) =>
  setAuth(direct ? { error: direct } : { isConnected: true, pubkey: PK, activePubkey: PK, method, error: null });
vi.mock('qrcode', () => ({ default: { toCanvas: () => Promise.resolve() }, toCanvas: () => Promise.resolve() }));
vi.mock('../lib/approveAfterListening.js', () => ({
  approveAfterListening: async (_s: unknown, go: () => Promise<Response>) => go(),
}));

import { useNostrAuth } from '../auth/index.js';
import { takeOrigin } from '../lib/connectionOrigin.js';
import { LoginModal } from './LoginModal.js';
import * as session from '../lib/session.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
declare const jsdom: { reconfigure(o: { url: string }): void };
const SIGNER = 'https://signer.cloistr.xyz';
const FIRST = 'Sign in or create an account';
let root: Root;
let isOpen: boolean;
let closes: number;

const render = () =>
  act(async () =>
    root.render(
      h(LoginModal, {
        isOpen,
        signerUrl: SIGNER,
        onClose: () => {
          closes++;
          isOpen = false;
        },
      }),
    ),
  );
const modal = () => document.querySelector('.cloistr-modal') as HTMLElement;
const title = () => modal().querySelector('h2')!.textContent;
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
async function click(label: string) {
  const b = [...modal().querySelectorAll('button')].find((e) => (e.getAttribute('aria-label') ?? e.textContent ?? '').trim() === label);
  expect(b, `button ${label}`).toBeTruthy();
  await act(async () => b!.click());
  await flush();
}
function type(id: string, v: string) {
  const el = modal().querySelector<HTMLInputElement>(`#${id}`)!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function submit() {
  await act(async () => {
    modal().querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await flush();
}
const enter = {
  password: async () => {
    await click('Sign in');
    type('lf-username', 'alice');
    type('lf-password', 'correct horse');
  },
  link: async () => {
    await click('Other ways to sign in');
    await click('Remote signer');
    type('bunker-url', LINK);
  },
  account: async () => {
    await click('Create an account');
    type('su-username', 'alice');
    type('su-password', 'correct horse battery');
    type('su-password-confirm', 'correct horse battery');
  },
};
/** Open again and look on every screen that has a field. */
async function expectNew() {
  if (modal()) await render(); // the app has heard onClose
  expect(modal(), 'the dialog is closed').toBeNull();
  isOpen = true;
  await render();
  expect(title()).toBe(FIRST);
  expect(modal().querySelector('[role="alert"], .cloistr-login-error')).toBeNull();
  const empty = () => {
    const fields = [...modal().querySelectorAll<HTMLInputElement>('input:not([type="radio"]):not([type="checkbox"])')];
    expect(fields.length).toBeGreaterThan(0);
    expect(fields.map((f) => f.value).join('')).toBe('');
  };
  await click('Sign in');
  empty();
  await click('Back');
  await click('Create an account');
  empty();
  await click('Back');
  await click('Other ways to sign in');
  await click('Remote signer');
  empty();
}

beforeAll(() => jsdom.reconfigure({ url: 'https://tasks.cloistr.xyz/' }));
beforeEach(async () => {
  store.state = { ...off };
  store.listeners.clear();
  direct = null;
  closes = 0;
  isOpen = true;
  (window as unknown as Record<string, unknown>).__CLOISTR_CONFIG__ = {
    signerUrl: SIGNER,
    baseDomain: 'cloistr.xyz',
    environment: 'production',
  };
  document.cookie.split(';').forEach((c) => {
    document.cookie = `${c.split('=')[0].trim()}=; domain=.cloistr.xyz; path=/; max-age=0`;
  });
  session.__resetSignOutWatch();
  vi.stubGlobal('fetch', async (url: string) => {
    const res = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (url.endsWith('/options')) return res({}, 404);
    if (url.endsWith('/users/login')) return res({ token: 't', user: {} });
    if (url.endsWith('/keys')) return res([{ id: 'k1', is_primary: true }]);
    return res({});
  });
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await render();
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('after a sign-in that worked, and a sign-out on the same page', () => {
  it.each([
    ['a password', async () => { await enter.password(); await submit(); approve(); await flush(); }],
    ['a signer link', async () => { await enter.link(); await submit(); }],
    ['a new account', async () => { await enter.account(); await submit(); approve(); await flush(); }],
    ['the extension', async () => { await click('Other ways to sign in'); await click('Browser extension'); }],
  ])('with %s', async (_how, signIn) => {
    await signIn();
    expect(store.state.isConnected).toBe(true);
    expect(closes).toBeGreaterThan(0);
    act(() => setAuth({ ...off }));
    await expectNew();
  });

  it('also when the app closes the dialog itself as soon as the page is connected', async () => {
    await enter.password();
    await submit();
    expect(title()).not.toBe(FIRST);
    isOpen = false;
    await render();
    approve();
    await flush();
    act(() => setAuth({ ...off }));
    await expectNew();
  });
});

describe('given up half way', () => {
  const close = {
    'the X': () => click('Close'),
    Escape: () =>
      act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      }),
    'the app': async () => {
      isOpen = false;
      await render();
    },
  };
  for (const [by, how] of Object.entries(close)) {
    it.each(Object.entries(enter))(`%s typed, closed by ${by}`, async (_what, fill) => {
      await fill();
      await how();
      await expectNew();
    });
  }

  it('an approval that comes after it was closed and opened again does not close it', async () => {
    await enter.password();
    await submit();
    isOpen = false;
    await render();
    isOpen = true;
    await render();
    closes = 0;
    approve();
    await flush();
    expect(closes).toBe(0);
  });
});

it('an error of an earlier sign-in is not shown again', async () => {
  direct = 'The extension said no';
  await click('Other ways to sign in');
  await click('Browser extension');
  expect(modal().textContent).toContain('The extension said no');
  await click('Close');
  await render();
  isOpen = true;
  await render();
  expect(modal().textContent).not.toContain('The extension said no');
});

describe('someone else signs in, in another tab, while it is open', () => {
  const elsewhere = async () => {
    session.saveSharedSession({ method: 'nip07', pubkey: OTHER }, { signIn: session.beginSignIn() });
    await act(async () => void window.dispatchEvent(new Event('focus')));
  };

  it('it starts anew', async () => {
    await enter.password();
    await elsewhere();
    expect(title()).toBe(FIRST);
    await click('Sign in');
    expect(modal().querySelector<HTMLInputElement>('#lf-password')!.value).toBe('');
    expect(closes).toBe(0);
  });

  it('a sign-in under way here is left to finish', async () => {
    await enter.password();
    await submit();
    const under = title();
    await elsewhere();
    expect(title()).toBe(under);
    approve();
    await flush();
    expect(closes).toBeGreaterThan(0);
  });
});

// From cloistr-pr's review of !113.
const verdicts: string[] = [];
/** As Stash does: isOpen={signInOpen && !isConnected}; and saves as the provider does, in an effect. */
function App() {
  const { authState } = useNostrAuth() as unknown as { authState: State };
  useEffect(() => {
    if (!authState.isConnected) return;
    const method = authState.method as 'nip07' | 'nip46';
    const origin = takeOrigin({ signer: null, method });
    verdicts.push(origin ? session.checkSharedSave({ method, pubkey: PK } as never, origin as never) : 'no-origin');
  }, [authState.isConnected]);
  return h(LoginModal, { isOpen: isOpen && !authState.isConnected, signerUrl: SIGNER, onClose: () => { closes++; } });
}
const app = async () => { verdicts.length = 0; await act(async () => root.render(h(App))); };

describe('the app closes the dialog in the render that connects', () => {
  it('extension', async () => {
    await app();
    await click('Other ways to sign in');
    const b = [...modal().querySelectorAll('button')].find((e) => (e.textContent ?? '').trim() === 'Browser extension')!;
    await act(async () => b.click());
    await flush();
    expect(verdicts).toEqual(['ok']);
  });
  it('remote signer link', async () => {
    await app();
    await enter.link();
    await submit();
    expect(verdicts).toEqual(['ok']);
  });
  it('password', async () => {
    await app();
    await enter.password();
    await submit();
    approve();
    await flush();
    expect(verdicts).toEqual(['ok']);
  });
});
