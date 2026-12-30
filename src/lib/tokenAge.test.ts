import { beforeEach, afterEach, expect, it, vi } from 'vitest';

const now = 1_800_000_000_000;
let signedOut = 0;
vi.mock('./session.js', () => ({ signedOutAt: () => signedOut }));
import { noteTokenSaved, noteTokenRenewed, tokenSavedAt } from './tokenAge.js';

beforeEach(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
    removeItem: (k: string) => void kept.delete(k),
  });
  vi.useFakeTimers({ now });
  signedOut = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('a sign-in after a sign-out stamped by a clock that runs ahead is not ended by it', () => {
  signedOut = now + 30_000;
  noteTokenSaved('a-new-token-of-this-sign-in');
  expect(tokenSavedAt('a-new-token-of-this-sign-in')).toBeGreaterThan(signedOut);
});

it('a renewed token keeps the time of its sign-in, so a sign-out in between still ends it', () => {
  noteTokenSaved('the-first-token-of-this-sign-in');
  signedOut = now + 1_000;
  vi.setSystemTime(now + 2_000);
  noteTokenRenewed('the-first-token-of-this-sign-in', 'the-renewed-token-of-the-same');
  expect(tokenSavedAt('the-renewed-token-of-the-same')).toBeLessThan(signedOut);
});
