/**
 * Unsaved work, when one person's page becomes another's: an account switch in
 * the header, the same switch made in another tab, or a new sign-in over it.
 *
 * A switch reaches every open Cloistr tab within seconds, also one nobody is
 * looking at, so the app cannot ask: it saves.
 */
import { useEffect, useLayoutEffect, useRef } from 'react';

export interface IdentityChange {
  /** Whose work is on the page: keep it under this pubkey. */
  from: string;
  /** Who the page is about to belong to. */
  to: string;
}

export interface SaveChange extends IdentityChange {
  /**
   * Aborted from the moment the signer may no longer be `from`'s. Look at it
   * right before each use of the signer. It is not meant to stop the save.
   */
  signal: AbortSignal;
}

export type SaveBeforeIdentityChange = (change: SaveChange) => void | Promise<void>;

/** A switch waits this long for the app to save, and then goes ahead. */
export const BEFORE_IDENTITY_CHANGE_LIMIT_MS = 2_000;

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

const savers = new Set<SaveBeforeIdentityChange>();
/** Set while a page's content is taken down because someone else has it now. */
let leaving: IdentityChange | null = null;
/** The switch that is waiting for the savers. A later choice replaces it. */
let waiting: object | null = null;

/** One for each round of saves that began while the signer was still `from`'s. */
const underWay = new Set<AbortController>();

/** The signer is about to be someone else's, or nobody's. */
function signerGoes(): void {
  for (const controller of underWay) controller.abort();
  underWay.clear();
}

/** Never throws: a failed save must not keep someone on another's page. */
async function call(save: SaveBeforeIdentityChange, change: IdentityChange, signal: AbortSignal): Promise<void> {
  try {
    await save({ ...change, signal });
  } catch (error) {
    console.error('Saving before the account change failed:', error);
  }
}

const saveAll = (change: IdentityChange, signal: AbortSignal): Promise<unknown> =>
  Promise.all([...savers].map((save) => call(save, change, signal)));

/**
 * The page has changed hands. Each saver has started, and done all it does
 * without waiting, on return.
 */
export function saveBeforeIdentityChange(change: IdentityChange): Promise<unknown> {
  signerGoes();
  return saveAll(change, AbortSignal.abort());
}

/** For the provider: content that goes from now until `null` goes for this reason. */
export function setLeaving(change: IdentityChange | null): void {
  leaving = change;
}

export const isSwitchWaiting = (): boolean => waiting !== null;

/**
 * Let the app save, then switch. Without a saver the switch is immediate.
 * `stillWanted` is asked after the wait: the person may have signed out.
 */
export async function switchAfterSaving(
  change: IdentityChange,
  doSwitch: () => unknown,
  stillWanted: () => boolean,
): Promise<void> {
  if (savers.size === 0) {
    waiting = null; // an earlier choice that still waits is overruled
    signerGoes();
    await doSwitch();
    return;
  }
  const mine = {};
  waiting = mine;
  const controller = new AbortController();
  underWay.add(controller);
  let saved = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    saveAll(change, controller.signal).then(() => { saved = true; }),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, BEFORE_IDENTITY_CHANGE_LIMIT_MS);
    }),
  ]);
  clearTimeout(timer);
  if (saved) underWay.delete(controller);
  if (waiting !== mine) return;
  waiting = null;
  signerGoes();
  if (stillWanted()) await doSwitch();
}

/**
 * Save unfinished work before this page becomes another person's.
 *
 * `save` gets `{ from, to, signal }`. Keep the work under `from`, and show it again only
 * to them. An account switch waits for it, at most 2 s. It runs once more, and
 * is not waited for, at the moment the page changes hands, for what was typed in
 * between; so it must be safe to run twice, and is best done without waiting:
 * write to `sessionStorage` first, send anything anywhere after that.
 *
 * The signer may belong to the new person: always in that second run, and in the
 * first one too once the 2 s are over, since a save that takes longer goes on
 * after the switch. `signal` is aborted from then on. Look at `signal.aborted`
 * right before you encrypt or sign, and if it is, save the work as it is. Do not
 * stop the save itself for it.
 *
 * It does not run when the person signs out: what may stay behind on a shared
 * computer then is the app's decision.
 *
 * Must be called inside SharedAuthProvider or BackendAuthProvider.
 */
export function useBeforeIdentityChange(save: SaveBeforeIdentityChange): void {
  const latest = useRef(save);
  useIsomorphicLayoutEffect(() => {
    latest.current = save;
  });
  useIsomorphicLayoutEffect(() => {
    const saver: SaveBeforeIdentityChange = (change) => latest.current(change);
    savers.add(saver);
    return () => {
      savers.delete(saver);
      if (!leaving) return;
      signerGoes();
      void call(saver, leaving, AbortSignal.abort());
    };
  }, []);
}
