// @vitest-environment jsdom
/**
 * Two-factor sign-in: the signer accepts the password but answers without a
 * token and asks for a code. The dialog must ask for it. Before, it said
 * "Login response missing token" and such an account could sign in nowhere.
 *
 * The signer's answers below are recorded from cloistr-signer cef6f23
 * (POST /api/v1/users/login with its real handler, two-factor turned on through
 * its own endpoints), and the fake signer refuses what that one refuses: a code
 * with a space in it, a recovery code in capitals, and one used before.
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

const URI = `nostrconnect://a1b2c3?relay=wss%3A%2F%2Frelay.test&secret=x&name=Test`;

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
  getSignupTerms: () => null,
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


const CODE_NEEDED =
  '{"token":"","expires_at":"0001-01-01T00:00:00Z","user":{"id":"","username":"","mfa_enabled":false,"is_admin":false,"created_at":"0001-01-01T00:00:00Z"},"mfa_required":true}';
const WRONG_CODE = '{"error":"invalid MFA code"}';
const SIGNED_IN =
  '{"token":"tok","expires_at":"2027-01-02T22:44:04.339777182-05:00","user":{"id":"32d8f4f7865f0185aef1ea1af4d0397d","username":"alice","pubkey":"0ce291d14c21192a45e0e36d0960774f2dc578d38fe07fcf68244dec65dded6d","mfa_enabled":true,"is_admin":false,"created_at":"2027-01-01T22:43:58.576416544-05:00","last_login":"2027-01-01T22:44:04.339874164-05:00"}}';
const APP_CODE = '042917';
const RECOVERY = '5266f75dc30cc353';

let root: Root;
let onClose: ReturnType<typeof vi.fn>;
let onSession: ReturnType<typeof vi.fn>;
let sent: Array<Record<string, unknown>>;
let recoveryLeft: string[];
/** Set to answer the next sign-ins with something else. */
let override: (() => Response) | null;

function login(init: RequestInit): Response {
  const body = JSON.parse(String(init.body)) as Record<string, unknown>;
  sent.push(body);
  if (override) return override();
  if (body.password !== 'correct horse') return res({ error: 'invalid credentials' }, 401);
  const code = body.mfa_code as string | undefined;
  if (!code) return res(JSON.parse(CODE_NEEDED));
  if (code === APP_CODE) return res(JSON.parse(SIGNED_IN));
  if (recoveryLeft.includes(code)) {
    recoveryLeft = recoveryLeft.filter((c) => c !== code);
    return res(JSON.parse(SIGNED_IN));
  }
  return res(JSON.parse(WRONG_CODE), 401);
}

function open(props: Record<string, unknown> = {}) {
  act(() => root.render(h(LoginModal, { isOpen: true, onClose, ...props } as never)));
}

beforeEach(() => {
  authStateMock.error = null;
  authStateMock.isConnected = false;
  attempts = [];
  sent = [];
  recoveryLeft = [RECOVERY];
  override = null;
  connectViaNostrConnect.mockClear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/users/login')) return login(init);
      if (url.endsWith('/keys')) return res([{ id: 'k1', is_primary: true }]);
      return res({});
    }),
  );
  onClose = vi.fn();
  onSession = vi.fn();
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  open();
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const modal = () => document.querySelector('.cloistr-modal') as HTMLElement;
const title = () => modal().querySelector('h2')!.textContent;
const field = () => modal().querySelector<HTMLInputElement>('#lf-code')!;
const button = (text: string) =>
  [...modal().querySelectorAll('button')].find((b) => b.textContent === text) as HTMLButtonElement | undefined;
const flush = () => act(async () => {});

function type(id: string, v: string) {
  const el = modal().querySelector<HTMLInputElement>(`#${id}`)!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function submit() {
  await act(async () => {
    modal().querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await flush();
}
async function enterPassword(password = 'correct horse') {
  act(() => button('Sign in')!.click());
  type('lf-username', 'alice');
  type('lf-password', password);
  await submit();
}
async function enterCode(code: string) {
  type('lf-code', code);
  await submit();
}

describe('an account with two-factor sign-in', () => {
  it('is asked for the code after the password, in a field phones and password managers can fill', async () => {
    await enterPassword();
    expect(title()).toBe('Enter your sign-in code');
    expect(modal().textContent).not.toContain('missing token');
    expect(modal().querySelector('.cloistr-error')).toBeNull();
    expect(field().getAttribute('autocomplete')).toBe('one-time-code');
    expect(field().inputMode || field().getAttribute('inputmode')).toBe('numeric');
    expect(document.activeElement).toBe(field());
    expect(modal().querySelector('label[for="lf-code"]')!.textContent).toBe('Code');
    expect(connectViaNostrConnect).not.toHaveBeenCalled();
  });

  it('is signed in with the right code', async () => {
    await enterPassword();
    await enterCode(APP_CODE);
    expect(sent).toHaveLength(2);
    expect(sent[0]).not.toHaveProperty('mfa_code');
    expect(sent[1]).toMatchObject({ username: 'alice', password: 'correct horse', mfa_code: APP_CODE });
    await act(async () => attempts[0].approve());
    await flush();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('can paste the code as the app shows it, with a space', async () => {
    await enterPassword();
    await enterCode(' 042 917\t');
    expect(sent[1].mfa_code).toBe(APP_CODE);
    expect(title()).toBe('Connecting…');
  });

  it('is told plainly that a code is wrong, and can enter the next one', async () => {
    await enterPassword();
    await enterCode('000000');
    expect(title()).toBe('Enter your sign-in code');
    const error = modal().querySelector('.cloistr-error')!;
    expect(error.textContent).toBe("That code didn't work. Enter the one your authenticator app shows now.");
    expect(error.getAttribute('role')).toBe('alert');
    expect(field().value).toBe('');
    expect(document.activeElement).toBe(field());
    await enterCode(APP_CODE);
    expect(title()).toBe('Connecting…');
    expect(modal().querySelector('.cloistr-error')).toBeNull();
  });

  it('cannot send what cannot be a code: the signer counts every wrong one toward a lockout', async () => {
    await enterPassword();
    const refused = async (codes: string[]) => {
      for (const code of codes) {
        type('lf-code', code);
        expect(button('Log In')!.disabled, code).toBe(true);
        await submit();
      }
    };
    await refused(['', '04291', '042 91', '- -   ', '0429170', '04291a', RECOVERY]);
    act(() => button('Use a recovery code')!.click());
    await refused(['', APP_CODE, RECOVERY.slice(1), RECOVERY + '0']);
    expect(sent).toHaveLength(1);
  });

  it('can use a recovery code, also typed in capitals, and hears when it was used before', async () => {
    await enterPassword();
    act(() => button('Use a recovery code')!.click());
    expect(modal().querySelector('label[for="lf-code"]')!.textContent).toBe('Recovery code');
    expect(field().getAttribute('inputmode')).toBe('text');
    expect(document.activeElement).toBe(field());
    await enterCode('5266F75D C30CC353');
    expect(sent[1].mfa_code).toBe(RECOVERY);
    expect(title()).toBe('Connecting…');

    await act(async () => button('Cancel')!.click());
    await enterPassword();
    act(() => button('Use a recovery code')!.click());
    await enterCode(RECOVERY);
    expect(modal().querySelector('.cloistr-error')!.textContent).toBe(
      "That recovery code didn't work. Each one works only once.",
    );
  });

  it('hears that a code was used already, with an empty field for the next one', async () => {
    await enterPassword();
    // Not recorded: the signer's change is not released yet. Code and words are from its author.
    override = () => res({ code: 'mfa_code_used', error: 'This code was used already. Wait for the next one.' }, 401);
    await enterCode(APP_CODE);
    expect(modal().querySelector('.cloistr-error')!.textContent).toBe('This code was used already. Wait for the next one.');
    expect(field().value).toBe('');
    expect(document.activeElement).toBe(field());
    override = null;
    await enterCode(APP_CODE);
    expect(title()).toBe('Connecting…');
  });

  it("shows the signer's own words for anything but a wrong code", async () => {
    await enterPassword();
    override = () => res({ error: 'account locked' }, 403);
    await enterCode(APP_CODE);
    expect(modal().querySelector('.cloistr-error')!.textContent).toBe('account locked');
  });

  it('Try again after a failed connect asks for a new code and does not send the old one', async () => {
    await enterPassword();
    await enterCode(APP_CODE);
    await act(async () => attempts[0].fail('Connection timed out'));
    await flush();
    await act(async () => button('Try again')!.click());
    await flush();
    expect(sent[2]).not.toHaveProperty('mfa_code');
    expect(title()).toBe('Enter your sign-in code');
    expect(modal().textContent, "the last attempt's error").not.toContain('Connection timed out');
    await enterCode(APP_CODE);
    await act(async () => attempts[1].approve());
    await flush();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Back forgets the password and the code', async () => {
    await enterPassword();
    type('lf-code', '042');
    act(() => button('Back')!.click());
    expect(title()).toBe('Sign in or create an account');
    act(() => button('Sign in')!.click());
    expect(modal().querySelector<HTMLInputElement>('#lf-password')!.value).toBe('');
  });

  it('closed while the password is checked, it opens again on the first screen', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const base = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/users/login')) await held;
      return base(url, init);
    });
    await enterPassword();
    await act(async () => (modal().querySelector('.cloistr-modal-close') as HTMLButtonElement).click());
    await act(async () => release());
    await flush();
    expect(title()).toBe('Sign in or create an account');
  });

  it("on the signer's own pages, gets its session only after the code", async () => {
    open({ mode: 'session', onSession });
    await enterPassword();
    expect(onSession).not.toHaveBeenCalled();
    await enterCode(APP_CODE);
    expect(onSession).toHaveBeenCalledWith(
      expect.objectContaining({ token: 'tok', username: 'alice', password: 'correct horse' }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

it('a wrong password is still a wrong password, and asks for no code', async () => {
  await enterPassword('wrong');
  expect(title()).toBe('Sign in with Cloistr');
  expect(modal().querySelector('.cloistr-error')!.textContent).toBe('invalid credentials');
});
