// @vitest-environment jsdom
/**
 * From cloistr-audit: one person with two keys (A and B) at the signer. This tab signed in
 * through the sign-in window, so its key list holds only A. In another tab they
 * switch to B, and a third page opens and restores B. Nobody signed out.
 */
import { it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
vi.mock('qrcode', () => ({ default: { toCanvas: () => Promise.resolve() }, toCanvas: () => Promise.resolve() }));
import { useNostrAuth } from '../auth/index.js';
import { SharedAuthProvider } from './SharedAuthProvider.js';
import * as session from '../lib/session.js';
import { claimConnection } from '../lib/connectionOrigin.js';

declare const jsdom: { reconfigure(o: { url: string }): void };
const A = 'ab'.repeat(32);
const B = 'cd'.repeat(32);
let root: Root;
let page: ReturnType<typeof useNostrAuth>;
const Page = () => ((page = useNostrAuth()), null);

beforeAll(() => jsdom.reconfigure({ url: 'https://tasks.cloistr.xyz/' }));
beforeEach(() => {
  const w = window as unknown as Record<string, unknown>;
  w.__CLOISTR_CONFIG__ = { signerUrl: 'https://signer.cloistr.xyz', baseDomain: 'cloistr.xyz', environment: 'production' };
  w.nostr = { getPublicKey: async () => A, signEvent: async (e: object) => ({ ...e, id: 'i', sig: 's' }) };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(
    String(url).endsWith('/api/v1/session') ? { authenticated: true }
      : String(url).endsWith('/api/v1/keys') ? { keys: [{ id: 'a', pubkey: A, is_primary: true }, { id: 'b', pubkey: B }] } : {}))));
  session.__resetSignOutWatch();
});
afterEach(() => { root.unmount(); vi.unstubAllGlobals(); });

it('a restore of the person\'s other key on another page keeps this tab signed in', async () => {
  root = createRoot(document.body.appendChild(document.createElement('div')));
  root.render(h(SharedAuthProvider, { autoConnect: false, signerUrl: 'https://signer.cloistr.xyz', children: h(Page) }));
  await vi.waitFor(() => expect(page).toBeTruthy());
  const attempt = session.beginSignIn();
  claimConnection(attempt, { method: 'nip07' });
  await page.connectNip07();
  attempt.done();
  await vi.waitFor(() => expect(session.getSharedSession()?.pubkey).toBe(A));
  await new Promise((r) => setTimeout(r, 10));
  // What the third page's restore writes: its own beginRestore(), key B.
  expect(session.saveSharedSession({ method: 'nip46', pubkey: B }, { restore: session.beginRestore() })).toBe(true);
  window.dispatchEvent(new Event('focus'));
  await new Promise((r) => setTimeout(r, 300));
  expect(page.authState.isConnected).toBe(true);
});
