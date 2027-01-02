// @vitest-environment jsdom
/**
 * `rememberExtension`: an extension sign-in survives a page load, and the
 * extension is never asked by the page itself.
 *
 * Real: @cloistr/auth's provider, SharedAuthProvider, lib/session. The signer is
 * @cloistr/auth's own where the installed version has one (2.1), else a stand-in
 * that keeps the same promises.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement as h, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const auth = vi.hoisted(() => ({ old: false }));
vi.mock('@cloistr/auth', async (orig) => {
  const real = await orig<Record<string, unknown>>();
  const fail = (code: string, message: string) => Object.assign(new Error(message), { code });
  const standIn = (pubkey: string) => {
    const listeners = new Set<() => void>();
    let wakes!: () => void;
    const signer = {
      awake: false,
      whenAwake: new Promise<void>((r) => { wakes = r; }),
      getPublicKey: async () => pubkey,
      signEvent: async (e: object) => {
        if (signer.awake) return e;
        listeners.forEach((l) => l());
        throw fail('NEEDS_CLICK', 'click');
      },
      wake: async () => {
        const ext = (window as unknown as { nostr?: { getPublicKey(): Promise<string> } }).nostr;
        if (!ext) throw fail('EXTENSION_NOT_FOUND', 'none');
        if ((await ext.getPublicKey()) !== pubkey) {
          throw fail('EXTENSION_OTHER_KEY', 'Your extension is now using another account. Switch it back, or sign in again.');
        }
        signer.awake = true;
        wakes();
      },
      onNeedsClick: (l: () => void) => (listeners.add(l), () => listeners.delete(l)),
    };
    return signer;
  };
  return {
    ...real,
    get rememberNip07() { return auth.old ? undefined : (real.rememberNip07 ?? standIn); },
  };
});

import { useNostrAuth } from '../auth/index.js';
import { SharedAuthProvider, useSharedSession } from './SharedAuthProvider.js';
import * as session from '../lib/session.js';

declare const jsdom: { reconfigure(o: { url: string }): void };
const A = 'ab'.repeat(32);
const B = 'cd'.repeat(32);
const SIGNER = 'https://signer.cloistr.xyz';
const note = { kind: 1, created_at: 1, tags: [], content: '', pubkey: A };
const soon = <T,>(check: () => T) => vi.waitFor(check, { timeout: 6000, interval: 10 });
const settle = () => new Promise((r) => setTimeout(r, 120));

let root: Root;
let page: ReturnType<typeof useNostrAuth>;
let shared: ReturnType<typeof useSharedSession>;
/** What the app does by itself as soon as it has a signer. */
let atOnce: ((signer: NonNullable<typeof page.signer>) => void) | undefined;
/** Every question that reached the extension. */
let asked: string[];
let account: string;
let answer: () => Promise<Response>;

beforeAll(() => jsdom.reconfigure({ url: 'https://discover.cloistr.xyz/' }));
beforeEach(() => {
  const w = window as unknown as Record<string, unknown>;
  w.__CLOISTR_CONFIG__ = { signerUrl: SIGNER, baseDomain: 'cloistr.xyz', environment: 'production' };
  auth.old = false;
  page = shared = undefined as never; // not the last test's
  atOnce = undefined;
  asked = [];
  account = A;
  w.nostr = {
    getPublicKey: async () => (asked.push('getPublicKey'), account),
    signEvent: async () => (asked.push('signEvent'), {}),
  };
  answer = async () => new Response('{"authenticated":false}');
  vi.stubGlobal('fetch', () => answer());
  session.__resetSignOutWatch();
  session.saveSharedSession({ method: 'nip07', pubkey: A }, { signIn: session.beginSignIn() });
});
afterEach(() => {
  root.unmount();
  document.body.innerHTML = '';
  localStorage.clear();
  sessionStorage.clear();
  document.cookie.split(';').forEach((c) => {
    document.cookie = `${c.split('=')[0].trim()}=; domain=.cloistr.xyz; path=/; max-age=0`;
  });
  vi.unstubAllGlobals();
});

function load(rememberExtension?: boolean) {
  const App = () => {
    page = useNostrAuth();
    shared = useSharedSession();
    const { signer } = page;
    useEffect(() => { if (signer) atOnce?.(signer); }, [signer]);
    return null;
  };
  root = createRoot(document.body.appendChild(document.createElement('div')));
  root.render(h(SharedAuthProvider, { signerUrl: SIGNER, rememberExtension, children: h(App) }));
}
const bar = () => document.querySelector('.cloistr-signout-notice');
const press = (label: string) =>
  [...bar()!.querySelectorAll('button')].find((b) => b.textContent === label)!.click();
const shown = () => soon(() => expect(page?.authState.pubkey).toBe(A));

it('off by default: signed out after a page load, and offered', async () => {
  load();
  await soon(() => expect(shared?.restoreSettled).toBe(true));
  expect([page.authState.isConnected, shared.offerExtension, shared.extensionAsleep]).toEqual([false, true, false]);
});

it('on: signed in after a page load, and the extension is not asked', async () => {
  load(true);
  await shown();
  await settle();
  expect(page.authState).toMatchObject({ isConnected: true, method: 'nip07' });
  expect([shared.restoreSettled, shared.extensionAsleep, asked, bar()]).toEqual([true, true, [], null]);
  expect(session.getSharedSession()).toEqual({ method: 'nip07', pubkey: A });
});

describe('the page needs a signature by itself', () => {
  beforeEach(async () => {
    load(true);
    await shown();
    await expect(page.signer!.signEvent(note)).rejects.toMatchObject({ code: 'NEEDS_CLICK' });
    await soon(() => expect(bar()).not.toBeNull());
    expect(asked).toEqual([]);
  });

  it('the button asks, and then the page is told', async () => {
    press('Continue with your extension');
    await soon(() => expect([shared.extensionAsleep, bar()]).toEqual([false, null]));
    expect(asked).toEqual(['getPublicKey']);
    expect(page.authState.pubkey).toBe(A);
  });

  it('the extension is on another account: says so, and nobody else is signed in', async () => {
    account = B;
    press('Continue with your extension');
    await soon(() => expect(bar()!.textContent).toContain('now using another account'));
    expect([shared.extensionAsleep, page.authState.pubkey, session.getSharedSession()?.pubkey]).toEqual([true, A, A]);
  });

  it('the extension is gone: says so', async () => {
    (window as unknown as Record<string, unknown>).nostr = undefined;
    press('Continue with your extension');
    await soon(() => expect(bar()!.textContent).toContain('No extension was found'));
  });

  it('"Not now" holds, also when the page tries again', async () => {
    press('Not now');
    await soon(() => expect(bar()).toBeNull());
    await page.signer!.signEvent(note).catch(() => {});
    await settle();
    expect([bar(), shared.extensionAsleep]).toEqual([null, true]);
  });
});

it('an app that needs a signature as it first renders gets the bar', async () => {
  const refused = vi.fn();
  atOnce = (signer) => void signer.signEvent(note).catch(refused);
  load(true);
  await soon(() => expect(bar()?.textContent).toContain('needs your extension'));
  expect([refused.mock.calls[0][0].code, asked]).toEqual(['NEEDS_CLICK', []]);
});

it('the signer cannot be reached: this person does not need it', async () => {
  answer = async () => new Response('', { status: 503 });
  load(true);
  await shown();
  expect([shared.signerUnreachable, asked]).toEqual([false, []]);
});

it('signed out in another app while the page was looking: stays signed out', async () => {
  answer = async () => {
    session.noteSignOut();
    session.clearSharedSession();
    return new Response('{"authenticated":false}');
  };
  load(true);
  await soon(() => expect(shared?.restoreSettled).toBe(true));
  await settle();
  expect([page.authState.isConnected, bar()]).toEqual([false, null]);
});

it('somebody else has signed in with their extension meanwhile: not taken over', async () => {
  answer = async () => {
    session.saveSharedSession({ method: 'nip07', pubkey: B }, { signIn: session.beginSignIn() });
    return new Response('{"authenticated":false}');
  };
  load(true);
  await soon(() => expect(shared?.restoreSettled).toBe(true));
  await settle();
  expect(page.authState.isConnected).toBe(false);
  expect(session.getSharedSession()?.pubkey).toBe(B);
});

it('not for a bunker sign-in', async () => {
  session.saveSharedSession({ method: 'nip46', pubkey: A }, { signIn: session.beginSignIn() });
  load(true);
  await soon(() => expect(shared?.restoreSettled).toBe(true));
  await settle();
  expect(page.authState.isConnected).toBe(false);
});

it('with an older @cloistr/auth it is as if switched off', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  auth.old = true;
  load(true);
  await soon(() => expect(shared?.restoreSettled).toBe(true));
  expect(page.authState.isConnected).toBe(false);
  expect(warn.mock.calls.flat().join()).toContain('needs @cloistr/auth 2.1');
  warn.mockRestore();
});
