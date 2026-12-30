import { useState } from 'react';
import { AuthProvider as BaseAuthProvider } from '@cloistr/auth';
import type { AuthProviderProps } from '@cloistr/auth';
import { authStorage, cleanStoredBunkerSecrets } from '../lib/bunkerAddress.js';

/**
 * @cloistr/auth's provider, which never stores a bunker address's pairing
 * secret and removes one an earlier version stored (lib/bunkerAddress.ts).
 */
export function AuthProvider({
  storage = typeof window !== 'undefined' ? authStorage : null,
  ...props
}: AuthProviderProps) {
  // Before the provider below first reads its storage.
  useState(cleanStoredBunkerSecrets);
  return <BaseAuthProvider storage={storage} {...props} />;
}
