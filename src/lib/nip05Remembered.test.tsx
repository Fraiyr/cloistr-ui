// @vitest-environment jsdom
/**
 * The account menu keeps the user's name across a reload.
 *
 * Reported from Tasks: the menu showed the user's address, and after a reload
 * a raw key ("cbba4bcf...5c"). Tasks drives the header with a pubkey only, so
 * the address is looked up again on every page load, and the lookup's answer
 * lived only in memory: a reload forgot it, and a lookup that did not finish
 * (signer session not ready, slow or offline host) left the key on screen.
 *
 * Now the last address the domain confirmed for a key is remembered in
 * localStorage and shown from the first paint. It is kept only while it can't
 * be re-checked: when the domain answers and no longer maps that name to this
 * key, it is dropped and the key shows (a confident wrong name is worse).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createElement as h, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { resolveNip05, useNip05, __clearNip05Cache } from './nip05.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PUBKEY = 'cb'.repeat(32);
const OTHER = 'cd'.repeat(32);
const SIGNER = 'https://signer.cloistr.xyz';
const ID_DOMAIN = 'cloistr.xyz';
const ADDRESS = 'fraiyr@cloistr.xyz';

const json = (body: unknown) =>
  Promise.resolve({ ok: true, json: () => Promise.resolve(body) } as Response);

/** The world where the first lookup succeeds: signer user fraiyr, cloistr.xyz maps it. */
const working = (url: string) => {
  if (url.includes('/api/v1/users/me')) return json({ username: 'fraiyr', pubkey: PUBKEY });
  if (url.startsWith('https://cloistr.xyz/.well-known/nostr.json')) return json({ names: { fraiyr: PUBKEY } });
  return Promise.resolve({ ok: false } as Response);
};
const offline = () => Promise.reject(new TypeError('Failed to fetch'));

let fetchMock: ReturnType<typeof vi.fn>;

/** A reload: memory is gone, localStorage stays. */
function reload() {
  __clearNip05Cache();
}

beforeEach(() => {
  localStorage.clear();
  __clearNip05Cache();
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function confirmOnce() {
  fetchMock.mockImplementation(working);
  expect(await resolveNip05(PUBKEY, undefined, SIGNER, ID_DOMAIN)).toBe(ADDRESS);
}

describe('remembered address across a reload', () => {
  it('keeps the confirmed address when the lookup after a reload cannot finish', async () => {
    await confirmOnce();
    reload();
    fetchMock.mockImplementation(offline);
    expect(await resolveNip05(PUBKEY, undefined, SIGNER, ID_DOMAIN)).toBe(ADDRESS);
  });

  it('keeps it when the signer session is not ready after a reload (users/me 401)', async () => {
    await confirmOnce();
    reload();
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/v1/users/me')) return Promise.resolve({ ok: false, status: 401 } as Response);
      return working(url);
    });
    // The re-check of the remembered address itself still succeeds.
    expect(await resolveNip05(PUBKEY, undefined, SIGNER, ID_DOMAIN)).toBe(ADDRESS);
  });

  it('drops it when the domain answers and no longer maps the name to this key', async () => {
    await confirmOnce();
    reload();
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/v1/users/me')) return Promise.resolve({ ok: false } as Response);
      if (url.includes('/.well-known/nostr.json')) return json({ names: {} });
      return Promise.resolve({ ok: false } as Response);
    });
    expect(await resolveNip05(PUBKEY, undefined, SIGNER, ID_DOMAIN)).toBeNull();
    // Gone for good: an offline reload now shows the key, not the old name.
    reload();
    fetchMock.mockImplementation(offline);
    expect(await resolveNip05(PUBKEY, undefined, SIGNER, ID_DOMAIN)).toBeNull();
  });

  it('drops it when the domain maps the name to a different key', async () => {
    await confirmOnce();
    reload();
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/v1/users/me')) return Promise.resolve({ ok: false } as Response);
      if (url.includes('/.well-known/nostr.json')) return json({ names: { fraiyr: OTHER } });
      return Promise.resolve({ ok: false } as Response);
    });
    expect(await resolveNip05(PUBKEY, undefined, SIGNER, ID_DOMAIN)).toBeNull();
  });

  it("never shows one key's remembered address for another key", async () => {
    await confirmOnce();
    reload();
    fetchMock.mockImplementation(offline);
    expect(await resolveNip05(OTHER, undefined, SIGNER, ID_DOMAIN)).toBeNull();
  });

  it('a newly confirmed address replaces the remembered one', async () => {
    await confirmOnce();
    reload();
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/v1/users/me')) return json({ username: 'fray', pubkey: PUBKEY });
      if (url.includes('/.well-known/nostr.json')) return json({ names: { fray: PUBKEY } });
      return Promise.resolve({ ok: false } as Response);
    });
    expect(await resolveNip05(PUBKEY, undefined, SIGNER, ID_DOMAIN)).toBe('fray@cloistr.xyz');
    reload();
    fetchMock.mockImplementation(offline);
    expect(await resolveNip05(PUBKEY, undefined, SIGNER, ID_DOMAIN)).toBe('fray@cloistr.xyz');
  });
});

describe('useNip05 after a reload', () => {
  let root: Root | null = null;
  let host: HTMLElement | null = null;
  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    root = null;
    host = null;
  });

  it('shows the remembered address on the first paint, not the key', async () => {
    await confirmOnce();
    reload();
    // A lookup that never answers: the first paint must not wait on it.
    fetchMock.mockImplementation(() => new Promise(() => {}));
    const seen: Array<string | null> = [];
    function Probe() {
      const address = useNip05(PUBKEY, undefined, SIGNER, ID_DOMAIN);
      seen.push(address);
      return h('span', null, address ?? 'key');
    }
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(h(Probe)));
    expect(seen[0]).toBe(ADDRESS);
    expect(seen).not.toContain(null);
    expect(host.textContent).toBe(ADDRESS);
  });
});
