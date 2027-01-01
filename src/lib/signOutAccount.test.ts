// @vitest-environment jsdom
/** A sign-out on a page left open must not end the session of the next person. */
import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { endSignerSession, onSignOut, resumeSignOut, resumeSignOutNotice, signedInWithoutSignerSession, signerSessionReplaced, signOutUnconfirmed, signOutUnderWay } from './signOut.js';
import * as session from './session.js';

declare const jsdom: { reconfigure(o: { url: string }): void };
const SIGNER = 'https://signer.cloistr.xyz';
const A = 'ab'.repeat(32);
const B = 'cd'.repeat(32);
/** Whose session the signer holds, and the keys of each account. */
let holds: string | null;
let owns: Record<string, string[]>;
let knowsAccount: boolean;
/** Of an account without keys of its own. */
let identity: string | null;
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
  identity = null;
  asked = [];
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    if (url.pathname === '/api/v1/session') {
      return new Response(JSON.stringify(holds ? { authenticated: true, pubkey: identity ?? owns[holds][0] } : { authenticated: false }));
    }
    if (url.pathname === '/api/v1/keys') {
      return holds ? new Response(JSON.stringify(owns[holds].map((pubkey) => ({ id: pubkey, pubkey })))) : new Response('', { status: 401 });
    }
    asked.push({ url, init });
    const named = url.searchParams.getAll('account');
    const account = named.find((k) => holds && (owns[holds].includes(k) || k === identity));
    if (knowsAccount && named.length && holds && !account) {
      return new Response(JSON.stringify({ code: 'account_mismatch' }), { status: 409 });
    }
    holds = null;
    // One that knows it says whose session it ended.
    return new Response(JSON.stringify(knowsAccount && account ? { account } : {}));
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

it('names every key the page knows as the person’s, each once', async () => {
  signIn(A);
  await endSignerSession(SIGNER, A, [B, A]);
  expect(asked[0].url.searchParams.getAll('account')).toEqual([A, B]);
  expect([holds, shared()]).toEqual([null, null]);
});

it('names at most 20 keys, which is what the signer takes: the shown and the active one first', async () => {
  const many = Array.from({ length: 21 }, (_, i) => i.toString(16).padStart(64, '0'));
  signIn(many[20]);
  await endSignerSession(SIGNER, A, [...many, A]);
  expect(asked[0].url.searchParams.getAll('account')).toEqual([A, many[20], ...many.slice(0, 18)]);
});

it('leaves out what is not a key: the signer refuses the whole request for it', async () => {
  signIn(A);
  await endSignerSession(SIGNER, A, ['npub1xyz', '', 'ab', B]);
  expect(asked[0].url.searchParams.getAll('account')).toEqual([A, B]);
});

it.each([['nobody is', false], ['somebody else is', true]])(
  'an account that is no hex key, %s signed in: the signer is not asked, now or after a page load',
  async (_what, other) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    if (other) signIn(B);
    const before = document.cookie;
    const heard = vi.fn();
    const stop = onSignOut(heard);
    expect(await endSignerSession(SIGNER, 'npub1xyz')).toBe(false);
    stop();
    expect(heard).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="alert"]')!.textContent).toContain('did not confirm it');
    document.body.innerHTML = '';
    await resumeSignOut(SIGNER);
    expect([asked.length, holds, document.cookie]).toEqual([0, 'account-a', before]);
    warn.mockRestore();
  },
);

it('without any key it names nobody, and ends the session whosever it is', async () => {
  await endSignerSession(SIGNER);
  expect(asked[0].url.search).toBe('');
  expect(holds).toBeNull();
});

// From cloistr-audit: the signer's own page does not write the shared cookies.
it('the cookies still name A, but somebody else is signed in at the signer: their session stays', async () => {
  signIn(A);
  holds = 'account-b';
  expect(await endSignerSession(SIGNER, A)).toBe(true);
  expect([holds, shared(), signOutUnconfirmed()]).toEqual(['account-b', null, false]);
  expect(document.querySelector('[role="alert"]')!.textContent).toContain('still signed in with another account');
});

it('the same, asked again after a page load', async () => {
  signIn(A);
  const works = globalThis.fetch;
  answersNothing();
  await endSignerSession(SIGNER, A, [A, 'ef'.repeat(32)]);
  document.body.innerHTML = '';
  holds = 'account-b';
  vi.stubGlobal('fetch', works);
  await resumeSignOut(SIGNER);
  expect(asked[0].url.searchParams.getAll('account')).toEqual([A, 'ef'.repeat(32)]);
  expect([holds, signOutUnconfirmed()]).toEqual(['account-b', false]);
});

it('left before the answer, and the signer’s session is another account’s: the next page says so', async () => {
  signIn(A);
  holds = 'account-b';
  const works = globalThis.fetch;
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  void endSignerSession(SIGNER, A);
  vi.stubGlobal('fetch', works);
  await resumeSignOut(SIGNER);
  expect(document.querySelector('[role="alert"]')!.textContent).toContain('still signed in with another account');
  expect(holds).toBe('account-b');
});

it('an extension sign-in after an unconfirmed sign-out: asked again with the first one’s keys', async () => {
  signIn(A);
  const works = globalThis.fetch;
  answersNothing();
  await endSignerSession(SIGNER, A);
  vi.stubGlobal('fetch', works);
  signedInWithoutSignerSession(SIGNER);
  await vi.waitFor(() => expect(asked).toHaveLength(1));
  expect(asked[0].url.searchParams.getAll('account')).toEqual([A]);
});

it('dismissed and loaded anew: still asked by name', async () => {
  signIn(A);
  const works = globalThis.fetch;
  answersNothing();
  await endSignerSession(SIGNER, A);
  alertButton('Dismiss').click();
  vi.stubGlobal('fetch', works);
  await resumeSignOut(SIGNER);
  expect(asked[0].url.searchParams.getAll('account')).toEqual([A]);
  expect(document.querySelector('[role="alert"]')).toBeNull();
});

it('signed in with an extension, beside a signer session: that one ends too if the page knows a key of it', async () => {
  const extensionKey = 'ef'.repeat(32);
  const signOut = async (known: string[]) => {
    session.saveSharedSession({ method: 'nip07', pubkey: extensionKey }, { signIn: session.beginSignIn() });
    await endSignerSession(SIGNER, extensionKey, known);
    return document.querySelector('[role="alert"]')?.textContent ?? null;
  };
  expect(await signOut([extensionKey])).toContain('still signed in with another account');
  expect(holds).toBe('account-a');
  document.body.innerHTML = '';
  expect(await signOut([extensionKey, A])).toBeNull();
  expect(holds).toBeNull();
});

it('a signer that does not know the account ends the session, as before', async () => {
  knowsAccount = false;
  signIn(B);
  const bIsSignedIn = session.watchForSignOut();
  expect(await endSignerSession(SIGNER, A)).toBe(true);
  expect(holds).toBeNull();
  expect([shared(), bIsSignedIn()], 'it does not say whose, so nobody else is signed out here').toEqual([B, true]);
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

it.each([
  ['of the same account', [A, B]],
  ['while the shown one is not the signer’s (an extension, a bunker)', [B]],
  ['while the active one is not the signer’s', [A]],
])("the person's own other key, known to the page, %s: signed out everywhere, at once", async (_what, keys) => {
  owns['account-a'] = keys;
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
  // It may also be the first person's own: only they can tell.
  expect(document.querySelector('[role="alert"]')!.textContent).toContain('still signed in with another account');
  expect(alertButton('Try again')).toBeUndefined();
  alertButton('Dismiss').click();
  expect(document.querySelector('[role="alert"]')).toBeNull();
});

describe('a key this page does not know, and the signer does not answer', () => {
  const alert = () => document.querySelector('[role="alert"]')?.textContent ?? null;
  const reload = () => {
    document.body.innerHTML = '';
    session.__resetSignOutWatch();
    return resumeSignOut(SIGNER);
  };
  let works: typeof fetch;
  beforeEach(async () => {
    owns['account-a'] = [A, B];
    signIn(B);
    localStorage.setItem('cloistr:bunker:pairing', 'old');
    works = globalThis.fetch;
    answersNothing();
    expect(await endSignerSession(SIGNER, A, [A])).toBe(false);
    expect(alert()).toContain('did not confirm it');
  });
  afterEach(() => localStorage.clear());

  it('the next page load asks again by name, and then signs out everywhere', async () => {
    const stillSignedIn = session.watchForSignOut();
    vi.stubGlobal('fetch', works);
    await reload();
    expect(asked.map((a) => a.url.searchParams.get('account'))).toEqual([A]);
    expect([alert(), shared(), stillSignedIn(), holds]).toEqual([null, null, false, null]);
    expect(localStorage.getItem('cloistr:bunker:pairing')).toBeNull();
    await reload();
    expect(asked, 'settled').toHaveLength(1);
  });

  it('says so on every page load until it is answered', async () => {
    await reload();
    expect(alert()).toContain('did not confirm it');
    await reload();
    expect(alert()).toContain('did not confirm it');
    vi.stubGlobal('fetch', works);
    alertButton('Try again').click();
    await vi.waitFor(() => expect(alert()).toBeNull());
    expect([shared(), holds]).toEqual([null, null]);
  });

  it('dismissed: goes on asking, silently', async () => {
    alertButton('Dismiss').click();
    await reload();
    expect(alert()).toBeNull();
    vi.stubGlobal('fetch', works);
    await reload();
    expect([shared(), holds]).toEqual([null, null]);
  });

  it('it was somebody else’s: theirs stays', async () => {
    owns = { 'account-a': [A], 'account-b': [B] };
    holds = 'account-b';
    vi.stubGlobal('fetch', works);
    await reload();
    expect([alert(), shared(), holds]).toEqual([null, B, 'account-b']);
  });

  it.each([
    ['in as the first person', () => signIn(A)],
    ['in as somebody else', () => signIn('12'.repeat(32))],
    ['out', () => (session.noteSignOut(), session.clearSharedSession())],
    ['out and in with the same key', () => (session.noteSignOut(), signIn(B))],
  ])('someone has signed %s since: not asked again', async (_what, then) => {
    const kept = sessionStorage.getItem('cloistr:signout:named')!;
    then();
    const now = shared();
    vi.stubGlobal('fetch', works);
    alertButton('Try again').click();
    await vi.waitFor(() => expect(alert()).toBeNull());
    expect(asked).toHaveLength(0);
    // The same when the page is loaded anew instead.
    sessionStorage.setItem('cloistr:signout:named', kept);
    await reload();
    expect([asked.length, alert(), shared(), holds]).toEqual([0, null, now, 'account-a']);
  });

  it('somebody else signs in while the signer is still being asked: theirs stays', async () => {
    const C = '12'.repeat(32);
    vi.stubGlobal('fetch', async (u: string, i: RequestInit) => {
      const answer = await works(u, i);
      signIn(C);
      return answer;
    });
    await reload();
    expect([asked.length, shared()]).toEqual([1, C]);
  });
});

it('left before the signer answered: the next page says nothing until it has had its time', async () => {
  owns['account-a'] = [A, B];
  signIn(B);
  let answer!: () => void;
  const works = globalThis.fetch;
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  void endSignerSession(SIGNER, A, [A]);
  document.body.innerHTML = '';
  vi.stubGlobal('fetch', async (u: string, i: RequestInit) => {
    await new Promise<void>((r) => (answer = r));
    return works(u, i);
  });
  const resumed = resumeSignOut(SIGNER);
  await new Promise((r) => setTimeout(r, 20));
  expect(document.querySelector('[role="alert"]')).toBeNull();
  answer();
  await resumed;
  expect([shared(), document.querySelector('[role="alert"]')]).toEqual([null, null]);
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

describe('an unconfirmed sign-out, seen from another app', () => {
  const alert = () => document.querySelector('[role="alert"]')?.textContent ?? null;
  /** Another host: the same cookies, and nothing else of this tab. */
  const otherApp = () => {
    document.body.innerHTML = '';
    sessionStorage.clear();
    session.__resetSignOutWatch();
    return resumeSignOut(SIGNER);
  };
  let works: typeof fetch;
  const unconfirmed = async (...args: [account?: string, keys?: string[]]) => {
    works = globalThis.fetch;
    answersNothing();
    await endSignerSession(SIGNER, ...args);
  };

  it('leaves someone who has signed in since alone', async () => {
    signIn(A);
    await unconfirmed(A);
    vi.stubGlobal('fetch', works);
    holds = 'account-b';
    await otherApp();
    expect(asked).toHaveLength(0);
    expect([holds, signOutUnconfirmed()]).toEqual(['account-b', false]);
  });

  it('the person had switched to another of their keys: their session ends', async () => {
    owns['account-a'] = [B, A];
    signIn(A);
    await unconfirmed(A);
    vi.stubGlobal('fetch', works);
    await otherApp();
    expect(asked.map((a) => a.url.searchParams.getAll('account'))).toEqual([[A]]);
    expect([holds, signOutUnconfirmed()]).toEqual([null, false]);
  });

  it('an account without keys of its own is known by its identity', async () => {
    owns['account-a'] = [];
    identity = A;
    signIn(A);
    await unconfirmed(A);
    vi.stubGlobal('fetch', works);
    await otherApp();
    expect([holds, signOutUnconfirmed()]).toEqual([null, false]);
  });

  it('the session is over: what is left of it goes, by a name that nobody has', async () => {
    signIn(A);
    await unconfirmed(A);
    vi.stubGlobal('fetch', works);
    holds = null;
    await otherApp();
    expect(asked.map((a) => a.url.searchParams.getAll('account'))).toEqual([['0'.repeat(64)]]);
    expect(signOutUnconfirmed()).toBe(false);
  });

  it('the signer said nobody is signed in, wrongly: not settled, and no session ends', async () => {
    signIn(A);
    await unconfirmed(A);
    vi.stubGlobal('fetch', async (u: string, i: RequestInit) =>
      u.endsWith('/session') ? new Response('{"authenticated":false}') : works(u, i));
    await otherApp();
    expect([asked.length, holds, signOutUnconfirmed()]).toEqual([1, 'account-a', true]);
  });

  it.each([['/api/v1/session'], ['/api/v1/keys']])('%s fails: not settled', async (path) => {
    signIn(A);
    await unconfirmed(A);
    vi.stubGlobal('fetch', async (u: string, i: RequestInit) =>
      u.endsWith(path) ? new Response('', { status: 503 }) : works(u, i));
    await otherApp();
    expect([asked.length, holds, signOutUnconfirmed()]).toEqual([0, 'account-a', true]);
  });

  it.each([
    ['signs in to the signer', () => signerSessionReplaced(), false],
    ['signs out in another tab', () => {
      session.noteSignOut();
      session.markSignedOut();
      session.noteSignedOutKey(B);
    }, true],
  ])('somebody %s while it is seeing whose session it is: called off', async (_what, then, marked) => {
    signIn(A);
    await unconfirmed(A);
    vi.stubGlobal('fetch', async (u: string, i: RequestInit) => {
      if (u.endsWith('/keys')) {
        expect(signOutUnderWay(), 'a sign-in waits for it').toBe(true);
        then();
      }
      return works(u, i);
    });
    await otherApp();
    expect([asked.length, holds, signOutUnconfirmed()]).toEqual([0, 'account-a', marked]);
  });

  it('a sign-out by an app that does not say whose: the mark names who was signed in', async () => {
    signIn(A);
    await unconfirmed();
    vi.stubGlobal('fetch', works);
    await otherApp();
    expect(asked[0].url.searchParams.getAll('account')).toEqual([A]);
    expect(holds).toBeNull();
  });

  it('a mark that names nobody: the signer is not asked, and no app restores a session', async () => {
    document.cookie = 'cloistr_signed_out=1; domain=.cloistr.xyz; path=/; secure'; // before 0.59.3
    await otherApp();
    expect([asked.length, signOutUnconfirmed(), holds]).toEqual([0, true, 'account-a']);
  });

  it("another person's later sign-out in another tab: asked for that one, not for this tab's", async () => {
    signIn(A);
    await unconfirmed(A);
    session.noteSignOut();
    session.markSignedOut();
    session.noteSignedOutKey(B);
    vi.stubGlobal('fetch', works);
    holds = 'account-b';
    await resumeSignOut(SIGNER);
    expect(asked[0].url.searchParams.getAll('account')).toEqual([B]);
  });

  describe('the key kept for it', () => {
    const kept = () => /cloistr_signed_out_key=([^;]*)/.exec(document.cookie)?.[1] ?? null;

    it('is written once, for a day at most, and asking again does not renew it', async () => {
      const written: string[] = [];
      const cookies = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')!;
      Object.defineProperty(document, 'cookie', {
        configurable: true,
        get: () => cookies.get!.call(document),
        set: (v: string) => { written.push(v); cookies.set!.call(document, v); },
      });
      try {
        signIn(A);
        await unconfirmed(A);
        await otherApp();
        await otherApp();
      } finally {
        delete (document as { cookie?: string }).cookie;
      }
      const mine = written.filter((c) => c.startsWith('cloistr_signed_out_key='));
      expect(mine).toHaveLength(1);
      expect(Number(/max-age=(\d+)/.exec(mine[0])![1])).toBe(86_400);
    });

    it.each([
      ['the signer confirms', async () => { vi.stubGlobal('fetch', works); await otherApp(); }],
      ['somebody signs in to the signer', async () => signerSessionReplaced()],
    ])('goes at once when %s', async (_what, then) => {
      signIn(A);
      await unconfirmed(A);
      expect(kept()).toMatch(/^[0-9a-f]{64}\.\d+$/);
      expect(document.cookie, 'it does not tell who').not.toContain(A);
      await then();
      expect([kept(), signOutUnconfirmed()]).toEqual([null, false]);
    });

    it('gone after a day: nobody is asked about, and still no app restores a session', async () => {
      signIn(A);
      await unconfirmed(A);
      document.cookie = 'cloistr_signed_out_key=; domain=.cloistr.xyz; path=/; max-age=0';
      vi.stubGlobal('fetch', works);
      await otherApp();
      expect([asked.length, signOutUnconfirmed()]).toEqual([0, true]);
    });

    it("left behind by an older version, it is not taken for a later sign-out's", async () => {
      signIn(A);
      await unconfirmed(A);
      session.noteSignOut(); // B signed out in an app before 0.59.3
      session.markSignedOut();
      vi.stubGlobal('fetch', works);
      await otherApp();
      expect([asked.length, signOutUnconfirmed()]).toEqual([0, true]);
    });
  });

  it('sent there by the sign-out itself: the notice is shown if the signer still does not confirm', async () => {
    signIn(A);
    await unconfirmed(A);
    await otherApp();
    expect(alert()).toContain('did not confirm it');
  });

  it('confirmed there: no notice', async () => {
    signIn(A);
    await unconfirmed(A);
    vi.stubGlobal('fetch', works);
    await otherApp();
    expect(alert()).toBeNull();
  });

  it('opened later, it says nothing', async () => {
    signIn(A);
    await unconfirmed(A);
    document.cookie = `cloistr_signed_out_at=${Date.now() - 31_000}; domain=.cloistr.xyz; path=/; secure`;
    await otherApp();
    expect(alert()).toBeNull();
    expect(signOutUnconfirmed()).toBe(true);
  });

  it('dismissed in the tab: not shown again there', async () => {
    signIn(A);
    await unconfirmed(A);
    alertButton('Dismiss').click();
    await resumeSignOut(SIGNER);
    expect(alert()).toBeNull();
  });
});

it('an answer that names a key nobody asked about signs nobody else out', async () => {
  signIn(B);
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ account: B })));
  expect(await endSignerSession(SIGNER, A)).toBe(true);
  expect(shared()).toBe(B);
});
