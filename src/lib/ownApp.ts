/**
 * How this app introduces itself to a signer. The person's list of connected
 * apps showed our own pages as "Unnamed app".
 *
 * The address is what counts: the signer groups by it. Both are the page's own
 * claim, and a signer must show them as such.
 */
import type { NostrConnectParams } from '@cloistr/auth';
import { getBaseDomain, isCloistrHostname } from './runtimeConfig.js';
import { defaultServices } from './service-data.js';

export function ownApp(): Pick<NostrConnectParams, 'appName' | 'appUrl'> {
  if (typeof window === 'undefined') return {};
  const { origin, hostname } = window.location;
  // An address like file:// has no origin to speak of.
  return /^https?:/.test(origin) ? { appName: ownName(hostname) ?? hostname, appUrl: origin } : {};
}

function ownName(hostname: string): string | undefined {
  try {
    if (!isCloistrHostname()) return undefined;
    if (hostname === getBaseDomain()) return 'Cloistr';
    // By the first label, so that it also fits tasks.staging.cloistr.xyz.
    const label = hostname.split('.')[0];
    const service = defaultServices.find((s) => new URL(s.url).hostname.split('.')[0] === label);
    return service && `Cloistr ${service.name}`;
  } catch {
    return undefined; // no runtime config: the host name will do
  }
}
