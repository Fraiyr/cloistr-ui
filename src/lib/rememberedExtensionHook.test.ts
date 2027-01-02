// @vitest-environment jsdom
/** One page shows A, then B: what A's extension still does is not B's. */
import { afterEach, beforeEach, expect, it } from 'vitest';
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useRememberedExtension, type RememberedExtension } from './rememberExtension.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function extension() {
  let wakes!: () => void;
  let needs!: () => void;
  const signer = {
    awake: false,
    whenAwake: new Promise<void>((r) => { wakes = r; }),
    onNeedsClick: (listener: () => void) => { needs = listener; return () => {}; },
  };
  return {
    signer: signer as unknown as RememberedExtension,
    answers: () => act(async () => { signer.awake = true; wakes(); }),
    needsClick: () => act(async () => needs()),
  };
}

let root: Root;
let now: ReturnType<typeof useRememberedExtension>;
const App = () => { now = useRememberedExtension(); return null; };
const show = (e: ReturnType<typeof extension>) => act(async () => now.remember(e.signer));
beforeEach(() => {
  root = createRoot(document.createElement('div'));
  act(() => root.render(h(App)));
});
afterEach(() => act(() => root.unmount()));

it('a late answer for A does not make B awake', async () => {
  const [a, b] = [extension(), extension()];
  expect([now.extension, now.asleep, now.needed]).toEqual([null, false, false]);
  await show(a);
  await show(b);
  expect(now.asleep).toBe(true);
  await a.answers();
  expect([now.extension === b.signer, now.asleep]).toEqual([true, true]);
  await b.answers();
  expect(now.asleep).toBe(false);
});

it('nor does it put B back to sleep when B has answered first', async () => {
  const [a, b] = [extension(), extension()];
  await show(a);
  await show(b);
  await b.answers();
  await a.answers();
  expect(now.asleep).toBe(false);
});

it('what A still needs does not ask B for a click', async () => {
  const [a, b] = [extension(), extension()];
  await show(a);
  await a.needsClick();
  expect(now.needed).toBe(true);
  await show(b);
  expect(now.needed).toBe(false);
  await a.needsClick();
  expect(now.needed).toBe(false);
  await b.needsClick();
  expect(now.needed).toBe(true);
});
