// @vitest-environment jsdom
/** An app with its own login (Mail): a signer that cannot be reached is not a sign-out. */
import { it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { createElement as h, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
vi.mock('qrcode', () => ({ default: { toCanvas: () => Promise.resolve() }, toCanvas: () => Promise.resolve() }));
import { BackendAuthProvider } from './BackendAuthProvider.js';
import * as session from '../lib/session.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
declare const jsdom: { reconfigure(o: { url: string }): void };
const SIGNER = 'https://signer.cloistr.xyz';
const PK = 'ab'.repeat(32);
let root: Root;
/** The signer's answer to each question whether this browser is signed in. */
let signer: (attempt: number) => Response;
let asked: number;
const app = () => document.getElementById('app');
const button = (label: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === label);
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const COULD_NOT = 'Could not sign you in automatically';

async function open() {
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () =>
    root.render(h(BackendAuthProvider, { config: { signerUrl: SIGNER }, children: h('p', { id: 'app' }, 'signed-out page') })),
  );
}

beforeAll(() => jsdom.reconfigure({ url: 'https://mail.cloistr.xyz/' }));
beforeEach(() => {
  vi.useFakeTimers();
  (window as unknown as Record<string, unknown>).__CLOISTR_CONFIG__ = {
    signerUrl: SIGNER,
    baseDomain: 'cloistr.xyz',
    environment: 'production',
  };
  session.__resetSignOutWatch();
  session.saveSharedSession({ method: 'nip46', pubkey: PK }, { signIn: session.beginSignIn() });
  asked = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === `${SIGNER}/api/v1/session`) return signer(++asked);
    return new Response('{}', { status: 404 });
  });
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

it('503 every time: tried three times, then said, never shown as signed out', async () => {
  signer = () => new Response('', { status: 503 });
  await open();
  await pass(8_000);
  expect(asked).toBeGreaterThanOrEqual(3);
  expect(document.body.textContent).toContain(COULD_NOT);
  expect(button('Try again')).toBeTruthy();
  expect(app()).toBeNull();
  await act(async () => button('Continue signed out')!.click());
  expect(app()).not.toBeNull();
  expect(session.getSharedSession()?.pubkey).toBe(PK);
});

it('503 once, then an answer: the answer counts', async () => {
  signer = (n) => (n === 1 ? new Response('', { status: 503 }) : new Response('{"authenticated":false}'));
  await open();
  await pass(8_000);
  expect(asked).toBeGreaterThanOrEqual(2);
  expect(document.body.textContent).not.toContain(COULD_NOT);
  expect(app()).not.toBeNull();
});

it('a signer that never answers: the same, after the limit', async () => {
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  await open();
  await pass(31_000);
  expect(document.body.textContent).toContain(COULD_NOT);
});

it('signed out meanwhile in another app: the signed-out page', async () => {
  signer = () => new Response('', { status: 503 });
  await open();
  await act(async () => {
    session.noteSignOut();
    session.clearSharedSession();
  });
  await pass(8_000);
  expect(document.body.textContent).not.toContain(COULD_NOT);
  expect(app()).not.toBeNull();
});

it.each([
  ['the limit passes', () => {}],
  ['the signer turns out to be down', (fail: () => void) => fail()],
])('after "Continue signed out" the app stays when %s', async (_name, then) => {
  let fail!: () => void;
  vi.stubGlobal('fetch', (url: string) =>
    url === `${SIGNER}/api/v1/session`
      ? new Promise((resolve) => {
          const before = fail;
          fail = () => (before?.(), resolve(new Response('', { status: 503 })));
        })
      : Promise.resolve(new Response('{}', { status: 404 })),
  );
  await open();
  await pass(10_500);
  await act(async () => button('Continue signed out')!.click());
  const page = app();
  expect(page).not.toBeNull();
  for (let i = 0; i < 6; i++) {
    then(fail);
    await pass(5_000);
  }
  expect(app(), 'the same page, not a new one').toBe(page);
  expect(document.body.textContent).not.toContain(COULD_NOT);
});
