// @vitest-environment jsdom
/**
 * A pop-up message shows symbols, not their escapes: in JSX text "\u00D7" is
 * six characters, and every app showed them on the close button (found by
 * cloistr-blossom).
 */
import { it, expect, afterEach } from 'vitest';
import { createElement as h, act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ToastProvider, useToast, type ToastVariant } from './Toast.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

function Show({ variant }: { variant: ToastVariant }) {
  const { toast } = useToast();
  useEffect(() => { toast('Saved', { variant }); }, []);
  return null;
}

it.each(['success', 'error', 'warning', 'info'] as const)('%s: a cross to close, and no escape in the text', (variant) => {
  const box = document.body.appendChild(document.createElement('div'));
  root = createRoot(box);
  act(() => root!.render(h(ToastProvider, null, h(Show, { variant }))));
  const message = document.querySelector('.cloistr-toast')!;
  const close = message.querySelector('button')!;
  expect(close.textContent).toBe('×');
  expect(close.getAttribute('aria-label')).toBe('Dismiss');
  expect(message.textContent).not.toContain('\\u');
  expect(message.querySelector('.cloistr-toast-icon')!.textContent).toHaveLength(1);
});
