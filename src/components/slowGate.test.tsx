// @vitest-environment jsdom
/** A signer that does not answer must not keep the person out of the app. */
import { it, expect, vi, beforeAll, beforeEach, afterEach, describe } from 'vitest';
import { createElement as h, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
vi.mock('qrcode', () => ({ default: { toCanvas: () => Promise.resolve() }, toCanvas: () => Promise.resolve() }));
import { SharedAuthProvider, useSharedSession } from './SharedAuthProvider.js';
import { BackendAuthProvider } from './BackendAuthProvider.js';
import { GATE_SLOW_AFTER_MS } from './AuthRestoreGate.js';
import * as session from '../lib/session.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
declare const jsdom: { reconfigure(o: { url: string }): void };
const SIGNER = 'https://signer.cloistr.xyz';
const PK = 'ab'.repeat(32);
let root: Root;
let shared: ReturnType<typeof useSharedSession>;
const App = () => ((shared = useSharedSession()), h('p', { id: 'app' }, 'the app'));
const app = () => document.getElementById('app');
const button = (label: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === label);
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
async function open(node: Parameters<Root['render']>[0]) {
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root.render(node));
}

beforeAll(() => jsdom.reconfigure({ url: 'https://tasks.cloistr.xyz/' }));
beforeEach(() => {
  vi.useFakeTimers();
  (window as unknown as Record<string, unknown>).__CLOISTR_CONFIG__ = {
    signerUrl: SIGNER,
    baseDomain: 'cloistr.xyz',
    environment: 'production',
  };
  session.__resetSignOutWatch();
  session.saveSharedSession({ method: 'nip46', pubkey: PK }, { signIn: session.beginSignIn() });
  vi.stubGlobal('fetch', () => new Promise(() => {})); // the signer hangs
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  document.cookie.split(';').forEach((c) => {
    document.cookie = `${c.split('=')[0].trim()}=; domain=.cloistr.xyz; path=/; max-age=0`;
  });
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe.each([
  ['SharedAuthProvider', () => h(SharedAuthProvider, { signerUrl: SIGNER, children: h(App) })],
  ['BackendAuthProvider', () => h(BackendAuthProvider, { config: { signerUrl: SIGNER }, children: h(App) })],
])('%s', (_name, provider) => {
  it('says that it takes long, and lets the person go on without ending the session', async () => {
    await open(provider());
    await pass(GATE_SLOW_AFTER_MS - 1_000);
    expect(document.body.textContent).toContain('Signing you in securely');
    expect(button('Try again')).toBeUndefined();
    await pass(1_500);
    expect(document.body.textContent).toContain('This takes longer than usual');
    expect(button('Try again')).toBeTruthy();
    expect(app()).toBeNull();
    await act(async () => button('Continue signed out')!.click());
    expect(app()).not.toBeNull();
    expect(shared.isResolving).toBe(false);
    expect(session.getSharedSession()?.pubkey).toBe(PK);
    expect(session.signedOutAt()).toBe(0);
  });
});

it('gate={false}: the app is there at once and can tell that the restore is running', async () => {
  await open(h(SharedAuthProvider, { signerUrl: SIGNER, gate: false, children: h(App) }));
  await pass(500);
  expect(app()).not.toBeNull();
  expect(shared.isResolving).toBe(true);
  expect(shared.restoreSettled).toBe(false);
  await pass(60_000);
  expect(shared.isResolving).toBe(false);
  expect(app()).not.toBeNull();
});
