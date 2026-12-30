/**
 * An app restoring the shared session through its own code cannot bring back a
 * person who signed out, including when the sign-out lands while a restore or
 * reconnect is already running.
 *
 * Found in Space: AuthProvider's restoreSession and retrySignerConnection read
 * the shared session (getSharedSession), connect the signer for seconds
 * (withSignerRetry), then write the session back (saveSharedSession). A
 * sign-out in that window was undone by the write, and every Cloistr app then
 * signed the person straight back in.
 *
 * Every save now says where it comes from (lib/session.ts). A restore is
 * refused if anyone signed out since it began, or if the cookies no longer hold
 * what it read. A sign-in the person started carries its own attempt.
 * - saveSharedSession() with no origin is a restore since the page loaded.
 * - watchForSignOut() gives apps the same check for their own state.
 * - withSignerRetry() rejects with SignedOutError (code SIGNED_OUT, terminal)
 *   when a sign-out happens while it runs, and makes no further attempt.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

type Session = typeof import('./session.js');
type SignOut = typeof import('./signOut.js');
type Retry = typeof import('./signerRetry.js');

let cookies: Map<string, string>;
let session: Session;
let signOut: SignOut;
let retry: Retry;

const PUBKEY = 'ab'.repeat(32);
const BUNKER = 'bunker://' + 'cd'.repeat(32) + '?relay=wss://relay.test';
const SIGNER = 'https://signer.cloistr.xyz';

/** Answer the signer's sign-out: true confirms, 'hang' never answers. */
function signerAnswers(answer: true | 'hang') {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => (answer === 'hang' ? new Promise(() => {}) : Promise.resolve({ ok: true } as Response))),
  );
}

beforeEach(async () => {
  cookies = new Map();
  const doc: Record<string, unknown> = { getElementById: () => null };
  Object.defineProperty(doc, 'cookie', {
    get: () => [...cookies].map(([k, v]) => `${k}=${v}`).join('; '),
    set: (val: string) => {
      const [pair] = val.split(';');
      const [k, ...v] = pair.split('=');
      if (val.includes('max-age=0')) cookies.delete(k.trim());
      else cookies.set(k.trim(), v.join('='));
    },
    configurable: true,
  });
  vi.stubGlobal('window', {
    location: { hostname: 'space.cloistr.xyz', protocol: 'https:' },
    __CLOISTR_CONFIG__: { environment: 'production', baseDomain: 'cloistr.xyz', cookieDomain: '.cloistr.xyz' },
  });
  vi.stubGlobal('document', doc);
  signerAnswers(true);
  // A fresh page: module state (what this page has seen) starts empty.
  vi.resetModules();
  session = await import('./session.js');
  signOut = await import('./signOut.js');
  retry = await import('./signerRetry.js');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const saved = () => ({ method: 'nip46' as const, pubkey: PUBKEY, bunkerUrl: BUNKER });

/** Another tab's sign-out, as its cookie arrives here. */
function signOutInAnotherTab(at = Date.now() + 5) {
  cookies.set('cloistr_signed_out_at', String(at));
}

/** A reload: this page's memory is gone, the cookies stay. */
async function reload() {
  vi.resetModules();
  session = await import('./session.js');
  signOut = await import('./signOut.js');
  retry = await import('./signerRetry.js');
}

describe('a bunker or extension sign-in after a sign-out the signer never confirmed', () => {
  it('survives a reload: the session is read, reconnected and saved again', async () => {
    session.saveSharedSession(saved());
    signerAnswers('hang');
    void signOut.endSignerSession(SIGNER);
    const attempt = session.beginSignIn();
    signOut.signedInWithoutSignerSession(SIGNER);
    expect(session.saveSharedSession(saved(), { signIn: attempt })).toBe(true);
    expect(session.isSignedOut(), 'the marker stays: such a sign-in does not clear it').toBe(true);

    await reload();
    expect(session.getSharedSession()?.pubkey).toBe(PUBKEY);
    const still = session.watchForSignOut();
    await expect(retry.withSignerRetry(() => Promise.resolve('signer'))).resolves.toBe('signer');
    expect(still()).toBe(true);
    expect(session.saveSharedSession(saved())).toBe(true);
  });
});

describe('a restore that began before a sign-out', () => {
  it('cannot write the session back when the sign-out lands mid-restore (signer never answers)', async () => {
    session.saveSharedSession(saved());
    // Space's restoreSession: read, then connect for a while...
    const read = session.getSharedSession();
    expect(read).not.toBeNull();
    signerAnswers('hang');
    void signOut.endSignerSession(SIGNER); // ...the person signs out meanwhile...
    // ...and the restore finishes and writes the session back.
    expect(session.saveSharedSession(saved())).toBe(false);
    expect(session.getSharedSession()).toBeNull();
    expect(cookies.has('cloistr_auth_pubkey')).toBe(false);
  });

  it('cannot write it back even after the signer confirmed the sign-out', async () => {
    session.saveSharedSession(saved());
    session.getSharedSession();
    await signOut.endSignerSession(SIGNER);
    expect(session.isSignedOut(), 'confirmed: the marker is gone').toBe(false);
    expect(session.saveSharedSession(saved())).toBe(false);
    expect(cookies.has('cloistr_auth_pubkey')).toBe(false);
  });

  it('cannot write it back after a sign-out in another tab', () => {
    session.saveSharedSession(saved());
    session.getSharedSession();
    signOutInAnotherTab();
    expect(session.saveSharedSession(saved())).toBe(false);
  });

  it('cannot write it back after a tab on an older library signs out (marker set, session cleared, no stamp)', () => {
    session.saveSharedSession(saved());
    const still = session.watchForSignOut();
    session.getSharedSession();
    session.markSignedOut();
    session.clearSharedSession();
    expect(still()).toBe(false);
    expect(session.saveSharedSession(saved())).toBe(false);
  });

  it("an older sign-out (before this page saw the session) does not block it", () => {
    signOutInAnotherTab(Date.now() - 60_000);
    expect(session.saveSharedSession(saved())).toBe(true);
    expect(session.saveSharedSession(saved()), 'a renewal').toBe(true);
  });
});

describe('signing in again after a sign-out', () => {
  it('a sign-in the person started saves its session, and so do its later saves', async () => {
    session.saveSharedSession(saved());
    await signOut.endSignerSession(SIGNER);
    const attempt = session.beginSignIn();
    expect(session.saveSharedSession(saved(), { signIn: attempt })).toBe(true);
    attempt.done();
    expect(session.getSharedSession()?.pubkey).toBe(PUBKEY);
    expect(session.saveSharedSession(saved(), { signIn: attempt })).toBe(true);
  });

  it('a save that names no sign-in is refused: it cannot be told from an old restore', async () => {
    session.saveSharedSession(saved());
    await signOut.endSignerSession(SIGNER);
    signOut.signerSessionReplaced();
    const attempt = session.beginSignIn();
    expect(session.saveSharedSession(saved())).toBe(false);
    expect(session.syncToSharedSession('nip46', PUBKEY, BUNKER)).toBe(false);
    expect(session.syncToSharedSession('nip46', PUBKEY, BUNKER, { signIn: attempt })).toBe(true);
  });

  it('a sign-in from before a sign-out, here or in another tab, does not count', async () => {
    const first = session.beginSignIn();
    session.saveSharedSession(saved(), { signIn: first });
    first.done();
    signOutInAnotherTab();
    expect(session.saveSharedSession(saved(), { signIn: first })).toBe(false);
    await new Promise((r) => setTimeout(r, 10));
    const second = session.beginSignIn();
    second.done();
    await signOut.endSignerSession(SIGNER);
    expect(session.saveSharedSession(saved(), { signIn: second })).toBe(false);
  });
});

describe('a slow reconnect when the signer confirms the sign-out before it ends', () => {
  it('stays signed out', async () => {
    session.saveSharedSession(saved());
    session.getSharedSession();
    let connected!: (v: string) => void;
    const reconnect = retry.withSignerRetry(() => new Promise<string>((r) => (connected = r)));
    await signOut.endSignerSession(SIGNER); // confirmed: the marker is already gone
    expect(session.isSignedOut()).toBe(false);
    connected('late signer');
    await expect(reconnect).rejects.toBeInstanceOf(retry.SignedOutError);
    expect(session.saveSharedSession(saved())).toBe(false);
    expect(session.getSharedSession()).toBeNull();
  });
});

const OTHER = 'ef'.repeat(32);
const other = () => ({ method: 'nip07' as const, pubkey: OTHER });

describe('an old restore while a sign-in is under way', () => {
  /** Signed in, a restore reads the session, then the person signs out. */
  async function signedOutWithOldRestoreRunning() {
    session.saveSharedSession(saved());
    const restore = session.beginRestore();
    await signOut.endSignerSession(SIGNER);
    return restore;
  }

  it('is refused during the sign-in, after it is given up, and after it worked', async () => {
    const restore = await signedOutWithOldRestoreRunning();
    const refused = () => {
      expect(session.saveSharedSession(saved(), { restore })).toBe(false);
      expect(session.saveSharedSession(saved())).toBe(false);
    };
    const first = session.beginSignIn();
    refused();
    first.abandon();
    refused();
    const second = session.beginSignIn();
    expect(session.saveSharedSession(other(), { signIn: second })).toBe(true);
    second.done();
    refused();
    expect(session.getSharedSession()?.pubkey).toBe(OTHER);
  });

  it('reading the session again does not make the old restore newer', async () => {
    const restore = await signedOutWithOldRestoreRunning();
    session.saveSharedSession(other(), { signIn: session.beginSignIn() });
    session.getSharedSession();
    session.hasSharedSession();
    session.renewSession();
    expect(session.saveSharedSession(saved(), { restore })).toBe(false);
    expect(session.saveSharedSession(saved())).toBe(false);
    expect(session.getSharedSession()?.pubkey).toBe(OTHER);
  });

  it('a sign-in that was given up cannot save, and giving it up clears nothing', async () => {
    await signedOutWithOldRestoreRunning();
    const attempt = session.beginSignIn();
    signOut.signerSessionReplaced(); // the password was accepted, the connect is still pending
    session.saveSharedSession(other(), { signIn: session.beginSignIn() });
    attempt.abandon(); // Cancel
    expect(session.saveSharedSession(saved(), { signIn: attempt })).toBe(false);
    expect(session.getSharedSession()?.pubkey, "someone else's session stays").toBe(OTHER);
  });

  it('two overlapping sign-ins: giving one up leaves the other alone, in either order', async () => {
    await signedOutWithOldRestoreRunning();
    const first = session.beginSignIn();
    const second = session.beginSignIn();
    const third = session.beginSignIn();
    first.abandon();
    expect(session.saveSharedSession(saved(), { signIn: first })).toBe(false);
    expect(session.saveSharedSession(other(), { signIn: second })).toBe(true);
    second.done();
    third.abandon();
    expect(session.getSharedSession()?.pubkey).toBe(OTHER);
  });
});

describe('the cookies changed while a restore ran, with no sign-out', () => {
  /** Another tab writing the shared session. */
  function anotherTabSignsIn(pubkey: string) {
    cookies.set('cloistr_auth_method', 'nip07');
    cookies.set('cloistr_auth_pubkey', pubkey);
    cookies.delete('cloistr_auth_bunker');
  }

  it.each([['held a session', true], ['held none', false]])(
    'another tab moved to another account (they %s at the start): nothing is written, and the page lets go',
    (_what, held) => {
      if (held) session.saveSharedSession(saved());
      const restore = session.beginRestore();
      anotherTabSignsIn(OTHER);
      const verdict = session.checkSharedSave(saved(), { restore });
      expect(verdict).toBe('moved');
      expect(session.endsConnection(verdict)).toBe(true);
      expect(session.saveSharedSession(saved(), { restore })).toBe(false);
      expect(session.getSharedSession()?.pubkey).toBe(OTHER);
    },
  );

  it('an app cleared the shared session on finding no signer session: not a sign-out for anyone else', async () => {
    session.saveSharedSession(saved());
    const restore = session.beginRestore();
    const still = session.watchForSignOut();
    const reconnect = retry.withSignerRetry(() => Promise.resolve('signer'));
    session.clearSharedSession(); // what Tasks does
    expect(still()).toBe(true);
    await expect(reconnect).resolves.toBe('signer');
    const verdict = session.checkSharedSave(saved(), { restore });
    expect(verdict).toBe('gone');
    expect(session.endsConnection(verdict), 'the page stays connected').toBe(false);
    expect(session.saveSharedSession(saved(), { restore }), 'but writes nothing back').toBe(false);
  });

  it('another tab rewrote it for the same key: nothing is written, nobody is signed out', () => {
    session.saveSharedSession(saved());
    const restore = session.beginRestore();
    anotherTabSignsIn(PUBKEY);
    const verdict = session.checkSharedSave(saved(), { restore });
    expect(verdict).toBe('changed');
    expect(session.endsConnection(verdict)).toBe(false);
  });

  it('a renewal keeps whatever is there now', () => {
    session.saveSharedSession(saved());
    anotherTabSignsIn(OTHER);
    session.renewSession();
    expect(session.getSharedSession()).toEqual(other());
    session.setSessionTTL('7d');
    expect(session.getSharedSession()).toEqual(other());
  });

  it('a page disconnecting clears the session it wrote, never a newer one', () => {
    session.saveSharedSession(saved());
    anotherTabSignsIn(OTHER);
    session.clearSharedSessionWrittenHere();
    expect(session.getSharedSession()?.pubkey).toBe(OTHER);
    session.clearSharedSession();
    session.saveSharedSession(saved(), { restore: session.beginRestore() });
    session.clearSharedSessionWrittenHere();
    expect(session.getSharedSession()).toBeNull();
  });
});

describe('a forged sign-out stamp', () => {
  // signed_out_at lives on .cloistr.xyz, so any subdomain can set it. A stamp
  // far in the future must not lock this browser out of every sign-in.
  const YEAR = 365 * 24 * 3600 * 1000;

  it('far in the future: ignored, so a restore and a reconnect still work', async () => {
    cookies.set('cloistr_signed_out_at', String(Date.now() + 10 * YEAR));
    expect(session.signedOutAt()).toBe(0);
    session.saveSharedSession(saved());
    session.getSharedSession();
    await expect(retry.withSignerRetry(() => Promise.resolve('signer'))).resolves.toBe('signer');
    expect(session.saveSharedSession(saved())).toBe(true);
  });

  it('far in the future: a sign-in afterwards still saves its session', () => {
    session.saveSharedSession(saved());
    cookies.set('cloistr_signed_out_at', String(Date.now() + 10 * YEAR));
    expect(session.saveSharedSession(saved(), { signIn: session.beginSignIn() })).toBe(true);
  });

  it('far in the future: a real sign-out still wins', () => {
    cookies.set('cloistr_signed_out_at', String(Date.now() + 10 * YEAR));
    session.saveSharedSession(saved());
    session.getSharedSession();
    signerAnswers('hang');
    void signOut.endSignerSession(SIGNER);
    expect(session.saveSharedSession(saved())).toBe(false);
  });

  it('up to 60 s ahead (another tab with a fast clock): still a sign-out', () => {
    session.saveSharedSession(saved());
    session.getSharedSession();
    signOutInAnotherTab(Date.now() + 30_000);
    expect(session.saveSharedSession(saved())).toBe(false);
  });

  it.each([['not a number', 'soon'], ['negative', '-5'], ['more than 60 s ahead', String(Date.now() + 120_000)]])(
    '%s: ignored',
    (_what, value) => {
      cookies.set('cloistr_signed_out_at', value);
      expect(session.signedOutAt()).toBe(0);
    },
  );
});

describe('withSignerRetry during a sign-out', () => {
  it('rejects with SignedOutError when a sign-out lands while connecting', async () => {
    let connected!: (v: string) => void;
    const running = retry.withSignerRetry(() => new Promise<string>((r) => (connected = r)));
    signerAnswers('hang');
    void signOut.endSignerSession(SIGNER);
    connected('signer');
    const err = await running.then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(retry.SignedOutError);
    expect((err as { code: string }).code).toBe('SIGNED_OUT');
    expect(retry.classifySignerError(err)).toBe('terminal');
  });

  it('makes no further attempt once signed out between attempts', async () => {
    const fn = vi.fn(() => Promise.reject(Object.assign(new Error('relay down'), { code: 'CONNECTION_FAILED' })));
    const sleep = vi.fn(async () => {
      signOutInAnotherTab();
    });
    const err = await retry.withSignerRetry(fn, { sleep, attempts: 3 }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(retry.SignedOutError);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('with no sign-out, resolves as before', async () => {
    await expect(retry.withSignerRetry(() => Promise.resolve('ok'))).resolves.toBe('ok');
  });
});
