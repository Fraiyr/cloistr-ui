// @vitest-environment jsdom
/**
 * The Sign In dialog's connecting step (found by cloistr-tooling's walk, fixed
 * after cloistr-pr's review):
 *
 * - The nostrconnect link carries a one-time secret. It is behind "Advanced:
 *   use another signer app" and masked there; Copy copies the real link, and
 *   if the clipboard refuses, the dialog says so and can show the full link.
 * - A failed or timed-out connect keeps the dialog open with "Signing in
 *   didn't finish." and Try again. Success is judged from the attempt's own
 *   session, not from the auth state the dialog held before the attempt.
 * - Try again runs one attempt at a time, and a result from an older attempt
 *   (a late timeout, a cancelled session) never touches the newer one.
 * - Cancel forgets the retry, which holds the password.
 * - A pasted bunker link is masked in its field.
 * - The close (X) button closes the dialog.
 *
 * The fake auth hook behaves like @cloistr/auth's: each render gets a fresh
 * copy of authState, connectViaNostrConnect resolves with nothing whether or
 * not it worked, and starting a connect clears the last error.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createElement as h, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('qrcode', () => ({ default: { toCanvas: () => Promise.resolve() }, toCanvas: () => Promise.resolve() }));

const authStateMock = {
  isConnecting: false,
  isConnected: false,
  pubkey: null as string | null,
  method: null as string | null,
  keys: [] as unknown[],
  error: null as string | null,
};

const SECRET = 'S3CR3Tvalue0123456789';
const URI = `nostrconnect://a1b2c3?relay=wss%3A%2F%2Frelay.test&secret=${SECRET}&name=Test`;

interface Attempt {
  approve: () => void;
  fail: (message: string) => void;
  /** The dialog called session.cancel(). */
  cancelled: boolean;
}
let attempts: Attempt[] = [];

const connectViaNostrConnect = vi.fn(
  async (_p: unknown, onUri: (uri: string, session: unknown) => void): Promise<void> => {
    authStateMock.error = null;
    let approve!: () => void;
    let fail!: (e: Error) => void;
    const approved = new Promise<void>((res, rej) => {
      approve = res;
      fail = rej;
    });
    approved.catch(() => {});
    const a: Attempt = { approve: () => approve(), fail: (m) => fail(new Error(m)), cancelled: false };
    attempts.push(a);
    onUri(URI, {
      approved,
      cancel: () => {
        a.cancelled = true;
        fail(new Error('Cancelled'));
      },
    });
    try {
      await approved;
      authStateMock.isConnected = true;
    } catch (e) {
      authStateMock.error = (e as Error).message;
    }
  },
);

vi.mock('../auth/index.js', () => ({
  useNostrAuth: () => ({
    authState: { ...authStateMock },
    signer: null,
    registerKey: vi.fn(),
    setKeys: vi.fn(),
    setActiveKey: vi.fn(),
    connectNip46: vi.fn(),
    connectNip07: vi.fn(),
    bootstrapKeys: vi.fn().mockResolvedValue(false),
    connectViaNostrConnect,
  }),
  useAuthHelpers: () => ({ isAuthenticated: false, isNip07Available: false }),
  isNip07Supported: () => false,
  isValidBunkerUrl: () => false,
}));
vi.mock('../lib/username.js', () => ({ isValidHumanName: () => true }));
vi.mock('../lib/approveAfterListening.js', () => ({
  approveAfterListening: vi.fn(async (_s: unknown, go: () => Promise<Response>) => go()),
}));
vi.mock('../lib/runtimeConfig.js', () => ({
  getSignerUrl: () => 'https://signer.test',
  getSignerHostname: () => 'signer.test',
}));
vi.mock('../lib/staySignedIn.js', () => ({
  fetchStaySignedInOptions: () => Promise.resolve(null),
  stayFieldsForLogin: () => ({}),
  describeGrant: () => '',
  STAY_LABELS: {},
}));

import { LoginModal } from './LoginModal.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const res = (body: unknown, status = 200) =>
  ({ ok: status < 300, status, json: () => Promise.resolve(body), headers: new Headers() }) as unknown as Response;

let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;
let approvalStatus: number;
let onClose: ReturnType<typeof vi.fn>;
let clipboard: string[];
let clipboardRefuses: boolean;

beforeEach(() => {
  authStateMock.error = null;
  authStateMock.isConnected = false;
  attempts = [];
  approvalStatus = 200;
  connectViaNostrConnect.mockClear();
  fetchMock = vi.fn(async (url: string) => {
    if (url.endsWith('/users/login')) return res({ token: 'tok', user: {} });
    if (url.endsWith('/keys')) return res([{ id: 'k1', is_primary: true }]);
    if (url.endsWith('/nostrconnect')) return res({}, approvalStatus);
    return res({});
  });
  vi.stubGlobal('fetch', fetchMock);
  clipboard = [];
  clipboardRefuses = false;
  Object.defineProperty(navigator, 'clipboard', {
    value: {
      writeText: (t: string) => {
        if (clipboardRefuses) return Promise.reject(new Error('NotAllowedError'));
        clipboard.push(t);
        return Promise.resolve();
      },
    },
    configurable: true,
  });
  onClose = vi.fn();
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(h(LoginModal, { isOpen: true, onClose })));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const modal = () => document.querySelector('.cloistr-modal') as HTMLElement;
const button = (text: string) =>
  [...modal().querySelectorAll('button')].find((b) => b.textContent === text) as HTMLButtonElement | undefined;
const flush = () => act(async () => {});
const logins = () => fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/users/login')).length;

function type(id: string, v: string) {
  const el = modal().querySelector<HTMLInputElement>(`#${id}`)!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** Sign in with a password; stops on the connecting step, attempt pending. */
async function signInWithPassword() {
  act(() => button('Sign in')!.click());
  type('lf-username', 'alice');
  type('lf-password', 'correct horse');
  await act(async () => {
    modal().querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await flush();
}

describe('the connect secret', () => {
  it('is never on screen; the link sits masked behind "Advanced: use another signer app"', async () => {
    await signInWithPassword();
    expect(modal().textContent).toContain('Connecting your identity');
    expect(modal().innerHTML).not.toContain(SECRET);
    expect(modal().textContent).not.toMatch(/Nostrconnect URI|Copy URI/);

    const details = modal().querySelector('details.cloistr-connect-advanced') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.querySelector('summary')!.textContent).toBe('Advanced: use another signer app');
    const code = details.querySelector('code')!.textContent!;
    expect(code).toContain('nostrconnect://a1b2c3');
    expect(code).toMatch(/secret=•+/);

    await act(async () => button('Copy link')!.click());
    expect(clipboard).toEqual([URI]);
    expect(button('Copied')).toBeTruthy();
  });

  it('when the clipboard refuses: says so, not "Copied", and can show the full link to copy by hand', async () => {
    clipboardRefuses = true;
    await signInWithPassword();
    await act(async () => button('Copy link')!.click());
    expect(button('Copied')).toBeUndefined();
    const details = modal().querySelector('details.cloistr-connect-advanced') as HTMLDetailsElement;
    expect(details.open, 'Advanced opens').toBe(true);
    expect(modal().textContent).toContain("Couldn't copy the link.");
    expect(modal().innerHTML).not.toContain(SECRET);
    act(() => button('Show the full link')!.click());
    expect(details.querySelector('code')!.textContent).toBe(URI);
  });

  it('a pasted bunker link is masked in its field', () => {
    act(() => button('Other ways to sign in')!.click());
    act(() => button('Remote signer')!.click());
    expect(modal().querySelector<HTMLInputElement>('#bunker-url')!.type).toBe('password');
  });
});

describe('when connecting fails', () => {
  it('keeps the dialog open with "Signing in didn\'t finish." and Try again', async () => {
    await signInWithPassword();
    await act(async () => attempts[0].fail('Connection timed out'));
    await flush();
    expect(onClose, 'a failed connect must not close the dialog').not.toHaveBeenCalled();
    expect(modal().textContent).toContain("Signing in didn't finish.");
    expect(modal().textContent).not.toContain('Connecting your identity');
    expect(button('Try again')).toBeTruthy();
  });

  it('Try again re-runs the sign-in, and success closes the dialog', async () => {
    await signInWithPassword();
    await act(async () => attempts[0].fail('Connection timed out'));
    await flush();
    await act(async () => {
      button('Try again')!.click();
    });
    await flush();
    expect(logins()).toBe(2);
    expect(connectViaNostrConnect).toHaveBeenCalledTimes(2);
    expect(modal().textContent).toContain('Connecting your identity');
    await act(async () => attempts[1].approve());
    await flush();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('two quick Try again clicks start one sign-in, not two', async () => {
    await signInWithPassword();
    await act(async () => attempts[0].fail('Connection timed out'));
    await flush();
    const again = button('Try again')!;
    await act(async () => {
      again.click();
      again.click();
    });
    await flush();
    expect(logins()).toBe(2);
  });

  it("an older attempt's late failure neither shows an error nor undoes the newer sign-in", async () => {
    // Attempt 1: the approval call fails, so the dialog offers Try again while
    // attempt 1's connect is still waiting.
    approvalStatus = 500;
    await signInWithPassword();
    expect(modal().textContent).toContain("Signing in didn't finish.");
    approvalStatus = 200;
    await act(async () => {
      button('Try again')!.click();
    });
    await flush();
    // Attempt 2 succeeds; then attempt 1 finally times out.
    await act(async () => attempts[1].approve());
    await flush();
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => attempts[0].fail('Connection timed out'));
    await flush();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(modal().textContent).not.toContain('Connection timed out');
    expect(modal().textContent).not.toContain("Signing in didn't finish.");
  });

  it('Cancel forgets the attempt: a later result changes nothing and Try again is gone', async () => {
    await signInWithPassword();
    await act(async () => button('Cancel')!.click());
    expect(modal().querySelector('h2')!.textContent).toBe('Sign in or create an account');
    await act(async () => attempts[0].approve());
    await flush();
    expect(onClose).not.toHaveBeenCalled();
    expect(button('Try again')).toBeUndefined();
  });
});

describe('Cancel while a sign-in is still starting', () => {
  it('a Try again cancelled before its connect starts does not reopen "Connecting", and its session is cancelled', async () => {
    await signInWithPassword();
    await act(async () => attempts[0].fail('Connection timed out'));
    await flush();
    // Hold Try again's password check, so Cancel lands before its connect starts.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: unknown) => {
      if (String(url).endsWith('/users/login')) await held;
      return base(url, init);
    });
    await act(async () => {
      button('Try again')!.click();
    });
    await act(async () => button('Cancel')!.click());
    expect(modal().querySelector('h2')!.textContent).toBe('Sign in or create an account');

    await act(async () => release());
    await flush();
    await flush();
    expect(modal().querySelector('h2')!.textContent, 'still on the first screen').toBe('Sign in or create an account');
    expect(modal().textContent).not.toContain('Connecting your identity');
    expect(attempts).toHaveLength(2);
    expect(attempts[1].cancelled, 'the late session is cancelled').toBe(true);
    expect(onClose).not.toHaveBeenCalled();
  });
});

const closeX = () => (modal().querySelector('.cloistr-modal-close') as HTMLButtonElement).click();
const pressEscape = () =>
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
const clickOutside = () => {
  const backdrop = document.querySelector('.cloistr-modal-overlay, .cloistr-modal-backdrop') as HTMLElement;
  backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
};

describe('closing', () => {
  it('the X button closes the dialog', () => {
    act(() => closeX());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the X button', closeX],
    ['Escape', pressEscape],
    ['a click outside', clickOutside],
  ])('%s while connecting cancels the sign-in, as Cancel does', async (_how, close) => {
    await signInWithPassword();
    expect(modal().textContent).toContain('Connecting your identity');
    await act(async () => close());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(attempts[0].cancelled, 'the session is cancelled').toBe(true);
    // Reopened, it is back on the first screen, not a dead "Connecting".
    expect(modal().querySelector('h2')!.textContent).toBe('Sign in or create an account');
    // The cancelled session's result changes nothing.
    await act(async () => attempts[0].approve());
    await flush();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('the X button during a Try again still checking the password: its late connect is cancelled', async () => {
    await signInWithPassword();
    await act(async () => attempts[0].fail('Connection timed out'));
    await flush();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: unknown) => {
      if (String(url).endsWith('/users/login')) await held;
      return base(url, init);
    });
    await act(async () => {
      button('Try again')!.click();
    });
    await act(async () => closeX());
    await act(async () => release());
    await flush();
    await flush();
    expect(attempts).toHaveLength(2);
    expect(attempts[1].cancelled, 'the late session is cancelled').toBe(true);
    expect(modal().textContent).not.toContain('Connecting your identity');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
