/**
 * A bunker address may carry a one-time pairing secret:
 *
 *     bunker://<signer key>?relay=wss://…&secret=…
 *
 * Whoever has it can pair their own client with that signer, so it is never
 * stored: not in the shared cookie, which every app on the domain receives, and
 * not in localStorage. No reconnect needs it.
 */

/** The address without its secret. Everything else is left exactly as it was. */
export function withoutBunkerSecret(address: string): string {
  const [beforeHash] = address.split('#', 1);
  const at = beforeHash.indexOf('?');
  if (at === -1) return address;
  const kept = beforeHash
    .slice(at + 1)
    .split('&')
    .filter((part) => !isSecret(part.split('=', 1)[0]));
  const query = kept.join('&');
  return beforeHash.slice(0, at) + (query ? `?${query}` : '');
}

function isSecret(name: string): boolean {
  try {
    return decodeURIComponent(name).trim().toLowerCase() === 'secret';
  } catch {
    return false;
  }
}

/**
 * Did the signer itself say no, rather than not answer? NIP-46 has no error
 * codes, so this goes by the words signers use; anything else is not a refusal.
 */
export function signerRefused(message: string | null | undefined): boolean {
  return /unauthori[sz]ed|not (?:authori[sz]ed|allowed)|forbidden|denied|rejected|revoked|expired|invalid secret/i.test(
    message ?? '',
  );
}

export const LINK_REFUSED = 'Your signer refused this link. It may be used or expired; make a new one.';

/** Where @cloistr/auth keeps an address: on its own, or inside a JSON record. */
const STORED = ['cloistr:auth:bunkerUrl', 'cloistr:auth:keys', 'cloistr_nip46_session'];

/** What may be stored in place of `value`. */
function storable(key: string, value: string): string {
  if (!STORED.includes(key)) return value;
  if (key === 'cloistr:auth:bunkerUrl') return withoutBunkerSecret(value);
  try {
    return JSON.stringify(
      JSON.parse(value, (k, v: unknown) =>
        k === 'bunkerUrl' && typeof v === 'string' ? withoutBunkerSecret(v) : v,
      ),
    );
  } catch {
    return value;
  }
}

/** Remove secrets an earlier version left in localStorage. */
export function cleanStoredBunkerSecrets(): void {
  try {
    for (const key of STORED) {
      const value = localStorage.getItem(key);
      if (value === null) continue;
      const clean = storable(key, value);
      if (clean !== value) localStorage.setItem(key, clean);
    }
  } catch {
    // Storage is blocked: then nothing was stored either.
  }
}

/** localStorage for @cloistr/auth's provider, which saves the whole address. */
export const authStorage: Storage = {
  get length() {
    return localStorage.length;
  },
  key: (i) => localStorage.key(i),
  clear: () => localStorage.clear(),
  getItem: (key) => localStorage.getItem(key),
  removeItem: (key) => localStorage.removeItem(key),
  setItem: (key, value) => localStorage.setItem(key, storable(key, value)),
};
