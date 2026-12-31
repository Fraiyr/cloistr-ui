// @vitest-environment jsdom
/** A sign-out on a page left open must not end the session of the next person. */
import { beforeAll, beforeEach, afterEach, expect, it, vi } from 'vitest';
import { endSignerSession, resumeSignOutNotice, signOutUnconfirmed } from './signOut.js';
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
  expect(document.querySelector('[role="alert"]')).not.toBeNull();
});

const shared = () => session.getSharedSession()?.pubkey ?? null;
const alertButton = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[role="alert"] button')].find((b) => b.textContent === label)!;
const answersNothing = () => vi.stubGlobal('fetch', async () => new Response('', { status: 503 }));

it.each([['confirmed', false], ['not confirmed', true]])(
  'someone else has signed in since, sign-out %s: no trace of it in the shared cookies',
  async (_what, down) => {
    signIn(B);
    holds = 'account-b';
    if (down) answersNothing();
    const before = document.cookie;
    const bIsSignedIn = session.watchForSignOut();
    expect(await endSignerSession(SIGNER, A)).toBe(!down);
    expect(document.cookie).toBe(before);
    expect([shared(), bIsSignedIn()]).toEqual([B, true]);
  },
);

it("the person's own other key, known to the page: signed out everywhere, at once", async () => {
  owns['account-a'] = [A, B];
  signIn(B);
  const stillSignedIn = session.watchForSignOut();
  const asking = endSignerSession(SIGNER, A, [A, B]);
  expect([shared(), stillSignedIn(), signOutUnconfirmed()]).toEqual([null, false, true]);
  await asking;
  expect([holds, signOutUnconfirmed()]).toEqual([null, false]);
});

it("the person's own other key, not known to the page: signed out everywhere once the signer has ended it", async () => {
  owns['account-a'] = [A, B];
  signIn(B);
  const stillSignedIn = session.watchForSignOut();
  await endSignerSession(SIGNER, A, [A]);
  expect([shared(), stillSignedIn(), holds]).toEqual([null, false, null]);
});

it('the next person uses an extension: the first one’s signer session ends, theirs stays', async () => {
  session.saveSharedSession({ method: 'nip07', pubkey: B }, { signIn: session.beginSignIn() });
  const bIsSignedIn = session.watchForSignOut();
  expect(await endSignerSession(SIGNER, A)).toBe(true);
  expect([holds, shared(), bIsSignedIn()]).toEqual([null, B, true]);
});

it('"Try again" after someone else has signed in names the first person', async () => {
  signIn(A);
  const works = globalThis.fetch;
  answersNothing();
  await endSignerSession(SIGNER, A);
  vi.stubGlobal('fetch', works);
  signIn(B);
  holds = 'account-b';
  alertButton('Try again').click();
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).toBeNull());
  expect([asked[0].url.searchParams.get('account'), holds, shared()]).toEqual([A, 'account-b', B]);
});

it('"Try again" after a page load leaves someone who signed in since alone', async () => {
  signIn(A);
  const works = globalThis.fetch;
  answersNothing();
  await endSignerSession(SIGNER, A);
  document.body.innerHTML = '';
  vi.stubGlobal('fetch', works);
  session.saveSharedSession({ method: 'nip07', pubkey: B }, { signIn: session.beginSignIn() });
  const bIsSignedIn = session.watchForSignOut();
  resumeSignOutNotice();
  alertButton('Try again').click();
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).toBeNull());
  expect([holds, shared(), bIsSignedIn()]).toEqual([null, B, true]);
});
