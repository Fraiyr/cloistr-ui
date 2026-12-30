// @vitest-environment jsdom
/**
 * A sign-out stamped by a page whose clock ran ahead (at most 60 s counts). The
 * clock is then put right. What happens next must still count in order: sign
 * in, stay signed in, sign out.
 */
import { beforeAll, beforeEach, afterEach, expect, it, vi } from 'vitest';
import * as session from './session.js';
import { noteTokenSaved, tokenSavedAt } from './tokenAge.js';

declare const jsdom: { reconfigure(o: { url: string }): void };
const now = 1_800_000_000_000;
const PERSON = { method: 'nip07' as const, pubkey: 'ab'.repeat(32) };
const TOKEN = 'the-token-of-this-sign-in';
const ELSEWHERE_ADDS = 100;

beforeAll(() => jsdom.reconfigure({ url: 'https://mail.cloistr.xyz/' }));
beforeEach(() => {
  (window as unknown as Record<string, unknown>).__CLOISTR_CONFIG__ = {
    signerUrl: 'https://signer.cloistr.xyz',
    baseDomain: 'cloistr.xyz',
    environment: 'production',
  };
  vi.useFakeTimers({ now: now + 30_000 });
  session.__resetSignOutWatch();
  session.noteSignOut();
  vi.setSystemTime(now);
  session.__resetSignOutWatch(); // another page, with the right time
});
afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
  for (const c of document.cookie.split(';')) {
    document.cookie = `${c.split('=')[0].trim()}=; domain=.cloistr.xyz; path=/; max-age=0; secure`;
  }
});

/** What another page, which knows only the cookie, stamps. This page keeps its own memory. */
function signOutElsewhere(): number {
  const cookie = () => Number(/(?:^|; )[^=;]*signed_out_at=(\d+)/.exec(document.cookie)![1]);
  const last = cookie();
  const stamp = Math.max(Date.now(), last + ELSEWHERE_ADDS);
  const name = /(?:^|; )([^=;]*signed_out_at)=/.exec(document.cookie)![1];
  document.cookie = `${name}=${stamp}; domain=.cloistr.xyz; path=/; secure`;
  return stamp;
}

it('a sign-out adds as much to the last stamp as signOutElsewhere() here', () => {
  const last = session.signedOutAt();
  session.noteSignOut();
  expect(session.signedOutAt()).toBe(last + ELSEWHERE_ADDS);
});

it('the stamp is ahead, as these tests need', () => {
  expect(session.signedOutAt()).toBeGreaterThan(Date.now());
});

it('a sign-out after the next sign-in ends it, also in an app that was closed', () => {
  noteTokenSaved(TOKEN);
  expect(session.signedOutAt()).toBeLessThanOrEqual(tokenSavedAt(TOKEN));
  vi.setSystemTime(now + 10_000);
  session.__resetSignOutWatch(); // in another app
  session.noteSignOut();
  expect(session.signedOutAt()).toBeGreaterThan(tokenSavedAt(TOKEN));
});

it('a sign-out on another page also ends the second attempt to sign in', () => {
  session.beginSignIn().abandon();
  const second = session.beginSignIn();
  expect(session.saveSharedSession(PERSON, { signIn: second })).toBe(true);
  const stamp = signOutElsewhere();
  expect(session.signedOutAt()).toBe(stamp);
  expect(session.checkSharedSave(PERSON, { signIn: second })).toBe('signed-out');
});

it('signing in is not refused, and the page stays signed in', () => {
  const attempt = session.beginSignIn();
  expect(session.saveSharedSession(PERSON, { signIn: attempt })).toBe(true);
  const stillSignedIn = session.watchForSignOut();
  vi.setSystemTime(now + 5_000);
  expect(stillSignedIn()).toBe(true);
});

it('nor on the page where the person has just signed out', () => {
  session.noteSignOut();
  const attempt = session.beginSignIn();
  expect(session.saveSharedSession(PERSON, { signIn: attempt })).toBe(true);
});

it('a reload restores that sign-in, and a sign-out during the restore stops it', () => {
  session.saveSharedSession(PERSON, { signIn: session.beginSignIn() });
  session.__resetSignOutWatch();
  expect(session.checkSharedSave(PERSON, { restore: session.beginRestore() })).toBe('ok');
  const restore = session.beginRestore();
  session.noteSignOut();
  expect(session.checkSharedSave(PERSON, { restore })).toBe('signed-out');
});
