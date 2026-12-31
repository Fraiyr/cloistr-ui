// @vitest-environment jsdom
/** A sign-out on a page left open must not end the session of the next person. */
import { beforeAll, beforeEach, afterEach, expect, it, vi } from 'vitest';
import { endSignerSession, signOutUnconfirmed } from './signOut.js';
import * as session from './session.js';

declare const jsdom: { reconfigure(o: { url: string }): void };
const SIGNER = 'https://signer.cloistr.xyz';
const A = 'ab'.repeat(32);
const B = 'cd'.repeat(32);
/** Whose session the signer holds, and the keys of each account. */
let holds: string | null;
let owns: Record<string, string[]>;
let knowsAccount: boolean;
let asked: Array<{ url: URL; init: RequestInit }>;

const signIn = (pubkey: string) => session.saveSharedSession({ method: 'nip46', pubkey }, { signIn: session.beginSignIn() });

beforeAll(() => jsdom.reconfigure({ url: 'https://tasks.cloistr.xyz/' }));
beforeEach(() => {
  (window as unknown as Record<string, unknown>).__CLOISTR_CONFIG__ = {
    signerUrl: SIGNER,
    baseDomain: 'cloistr.xyz',
    environment: 'production',
  };
  session.__resetSignOutWatch();
  holds = 'account-a';
  owns = { 'account-a': [A], 'account-b': [B] };
  knowsAccount = true;
  asked = [];
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    asked.push({ url, init });
    const account = url.searchParams.get('account');
    if (knowsAccount && account && holds && !owns[holds].includes(account)) {
      return new Response(JSON.stringify({ code: 'account_mismatch' }), { status: 409 });
    }
    holds = null;
    return new Response('{}');
  });
});
afterEach(() => {
  document.body.innerHTML = '';
  sessionStorage.clear();
  document.cookie.split(';').forEach((c) => {
    document.cookie = `${c.split('=')[0].trim()}=; domain=.cloistr.xyz; path=/; max-age=0`;
  });
  vi.unstubAllGlobals();
});

it('someone else has signed in since: their session stays, and this sign-out is done', async () => {
  signIn(B);
  holds = 'account-b';
  expect(await endSignerSession(SIGNER, A)).toBe(true);
  expect(holds).toBe('account-b');
  expect(signOutUnconfirmed()).toBe(false);
  expect(document.querySelector('[role="alert"]')).toBeNull();
});

it("the person's own other key is active: signed out", async () => {
  owns['account-a'] = [A, B];
  signIn(B);
  expect(await endSignerSession(SIGNER, A)).toBe(true);
  expect(holds).toBeNull();
});

it('the usual sign-out names nobody', async () => {
  signIn(A);
  await endSignerSession(SIGNER, A);
  expect(asked[0].url.search).toBe('');
  expect(holds).toBeNull();
});

it('signed in with an extension, beside a signer session: that one ends too', async () => {
  const extensionKey = 'ef'.repeat(32);
  session.saveSharedSession({ method: 'nip07', pubkey: extensionKey }, { signIn: session.beginSignIn() });
  await endSignerSession(SIGNER, extensionKey);
  expect(holds).toBeNull();
});

it('a signer that does not know the account ends the session, as before', async () => {
  knowsAccount = false;
  signIn(B);
  expect(await endSignerSession(SIGNER, A)).toBe(true);
  expect(holds).toBeNull();
});

it('needs no permission request first: it must get out while the page closes', async () => {
  signIn(B);
  await endSignerSession(SIGNER, A);
  const { init } = asked[0];
  expect(init).toMatchObject({ method: 'POST', keepalive: true, credentials: 'include' });
  expect(init.headers).toBeUndefined();
  expect(init.body).toBeUndefined();
});

it('any other refusal is not a confirmation', async () => {
  signIn(B);
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ code: 'something_else' }), { status: 409 }));
  expect(await endSignerSession(SIGNER, A)).toBe(false);
  expect(signOutUnconfirmed()).toBe(true);
});
