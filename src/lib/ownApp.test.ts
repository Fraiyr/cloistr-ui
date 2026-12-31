// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { startNostrConnect } from '@cloistr/auth';
import { ownApp } from './ownApp.js';

declare const jsdom: { reconfigure(o: { url: string }): void };
const config = (c?: object) => { (window as unknown as Record<string, unknown>).__CLOISTR_CONFIG__ = c; };
afterEach(() => config());

it.each([
  ['https://stash.cloistr.xyz/a/b?c=d#e', 'cloistr.xyz', 'Cloistr Stash', 'https://stash.cloistr.xyz'],
  ['https://mail.staging.cloistr.xyz/', 'staging.cloistr.xyz', 'Cloistr Email', 'https://mail.staging.cloistr.xyz'],
  ['https://cloistr.xyz/', 'cloistr.xyz', 'Cloistr', 'https://cloistr.xyz'],
  // Not in our list, and not ours: the host name, never one of our names.
  ['https://new.cloistr.xyz/', 'cloistr.xyz', 'new.cloistr.xyz', 'https://new.cloistr.xyz'],
  ['https://stash.example.org/', 'example.org', 'stash.example.org', 'https://stash.example.org'],
  ['http://localhost:5173/x', undefined, 'localhost', 'http://localhost:5173'],
])('%s', (url, baseDomain, appName, appUrl) => {
  jsdom.reconfigure({ url });
  config(baseDomain ? { baseDomain } : undefined);
  expect(ownApp()).toEqual({ appName, appUrl });
});

it('the address the signer gets carries both', () => {
  jsdom.reconfigure({ url: 'https://stash.cloistr.xyz/' });
  config({ baseDomain: 'cloistr.xyz' });
  const link = startNostrConnect({ relayUrls: ['ws://127.0.0.1:1'], ...ownApp() });
  link.cancel();
  const params = new URL(link.uri).searchParams;
  expect([params.get('name'), params.get('url')]).toEqual(['Cloistr Stash', 'https://stash.cloistr.xyz']);
});
