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
 * The defaults now, for every app using these helpers, comparing what CHANGED
 * since the restore began (as cloistr-space's own fix does), not the
 * unconfirmed-sign-out marker alone: that goes once the signer confirms, and
 * stays after a later bunker or extension sign-in.
 * - saveSharedSession() refuses (returns false) when someone signed out, in
 *   this tab or another, since this page last saw or wrote the session, unless
 *   a sign-in on this page came after it.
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
    signOut.signedInWithoutSignerSession(SIGNER);
    expect(session.saveSharedSession(saved())).toBe(true);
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
  it('with a password or passkey (the signer session is replaced): the session is saved', async () => {
    session.saveSharedSession(saved());
    await signOut.endSignerSession(SIGNER);
    signOut.signerSessionReplaced();
    expect(session.saveSharedSession(saved())).toBe(true);
    expect(session.getSharedSession()?.pubkey).toBe(PUBKEY);
  });

  it('with an extension or a bunker: the session is saved', async () => {
    session.saveSharedSession(saved());
    await signOut.endSignerSession(SIGNER);
    signOut.signedInWithoutSignerSession(SIGNER);
    expect(session.saveSharedSession(saved())).toBe(true);
  });

  it('a sign-in that came before another tab signed out does not count', () => {
    session.saveSharedSession(saved());
    signOut.signerSessionReplaced();
    signOutInAnotherTab();
    expect(session.saveSharedSession(saved())).toBe(false);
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

describe('a sign-in that is started and then abandoned', () => {
  /** Signed in, a restore reads the session, then the person signs out. */
  async function signedOutWithOldRestoreRunning() {
    session.saveSharedSession(saved());
    session.getSharedSession();
    await signOut.endSignerSession(SIGNER);
  }

  it('cancelled or failed before the old restore finishes: the restore is still refused', async () => {
    await signedOutWithOldRestoreRunning();
    const attempt = session.beginSignIn();
    attempt.abandon(); // Cancel, or a wrong password
    expect(session.saveSharedSession(saved())).toBe(false);
    expect(session.getSharedSession()).toBeNull();
  });

  it('the old restore finishes while it is under way, then it fails: that session is cleared', async () => {
    await signedOutWithOldRestoreRunning();
    const attempt = session.beginSignIn();
    expect(session.saveSharedSession(saved()), 'allowed while the sign-in is under way').toBe(true);
    attempt.abandon();
    expect(session.getSharedSession()).toBeNull();
    expect(cookies.has('cloistr_auth_pubkey')).toBe(false);
  });

  it('a sign-in that works keeps its session', async () => {
    await signedOutWithOldRestoreRunning();
    const attempt = session.beginSignIn();
    expect(session.saveSharedSession(saved())).toBe(true);
    attempt.done();
    expect(session.getSharedSession()?.pubkey).toBe(PUBKEY);
    expect(session.saveSharedSession(saved()), 'a later renewal').toBe(true);
  });

  it('a password accepted inside an attempt does not make it final: Cancel still withdraws it', async () => {
    await signedOutWithOldRestoreRunning();
    const attempt = session.beginSignIn();
    signOut.signerSessionReplaced(); // the password was accepted, the connect is still pending
    attempt.abandon(); // Cancel
    expect(session.saveSharedSession(saved())).toBe(false);
  });

  it('outside any attempt, noteSignIn still records a sign-in (apps with their own sign-in)', async () => {
    await signedOutWithOldRestoreRunning();
    signOut.signerSessionReplaced();
    expect(session.saveSharedSession(saved())).toBe(true);
  });

  it('abandoning an older attempt leaves a newer one standing', async () => {
    await signedOutWithOldRestoreRunning();
    const first = session.beginSignIn();
    const second = session.beginSignIn();
    first.abandon();
    expect(session.saveSharedSession(saved())).toBe(true);
    second.done();
    expect(session.getSharedSession()?.pubkey).toBe(PUBKEY);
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
    signOut.signerSessionReplaced();
    expect(session.saveSharedSession(saved())).toBe(true);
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
