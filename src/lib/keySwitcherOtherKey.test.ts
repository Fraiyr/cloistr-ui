// @vitest-environment jsdom
/** Switching to an extension's account while the extension is on another one. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AuthProvider } from '@cloistr/auth';
import { useKeySwitcherBootstrap } from './keySwitcher.js';
import { signerFailureMessage } from './signerRetry.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const SIGNER = 'https://signer.cloistr.xyz';
const A = 'ab'.repeat(32);
const B = 'cd'.repeat(32);

let root: Root;
let resolve: ReturnType<typeof useKeySwitcherBootstrap>['resolveSigner'];
beforeEach(() => {
  const w = window as unknown as Record<string, unknown>;
  w.__CLOISTR_CONFIG__ = { signerUrl: SIGNER, baseDomain: 'cloistr.xyz', environment: 'production' };
  w.nostr = { getPublicKey: async () => B, signEvent: vi.fn() };
  const Probe = () => {
    resolve = useKeySwitcherBootstrap(SIGNER, false).resolveSigner;
    return null;
  };
  root = createRoot(document.createElement('div'));
  act(() => root.render(h(AuthProvider, { autoRestore: false, children: h(Probe) })));
});
afterEach(() => {
  act(() => root.unmount());
  delete (window as unknown as Record<string, unknown>).nostr;
});

it('refused, and the recovery screen says why', async () => {
  const error = await resolve({ pubkey: A, method: 'nip07' }).catch((e: unknown) => e);
  expect(error).toMatchObject({ code: 'EXTENSION_OTHER_KEY' });
  expect(signerFailureMessage(error)).toEqual({
    title: 'Your extension uses another account',
    detail: 'Nothing was signed. Your extension is now using another account. Switch it back, or sign in again.',
  });
});

it('on the same account it is given', async () => {
  expect(await (await resolve({ pubkey: B, method: 'nip07' })).getPublicKey()).toBe(B);
});
