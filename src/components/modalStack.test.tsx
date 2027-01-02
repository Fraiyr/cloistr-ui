// @vitest-environment jsdom
/** Found by cloistr-tasks in 0.60.0's Modal. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createElement as h, act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Modal } from './Modal.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let button: HTMLButtonElement;
beforeEach(() => {
  button = document.body.appendChild(document.createElement('button'));
  button.focus();
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
});
const key = (k: string, shiftKey = false) => {
  const e = new KeyboardEvent('keydown', { key: k, shiftKey, bubbles: true, cancelable: true });
  act(() => void (document.activeElement ?? document.body).dispatchEvent(e));
  return e;
};
const id = () => document.activeElement?.id;
const dialogs = () => [...document.querySelectorAll('[role=dialog]')];

it('a render of the page leaves the cursor where the person is typing', () => {
  let again!: (n: number) => void;
  const Page = () => {
    const [n, set] = useState(0);
    again = set;
    return h(Modal, { isOpen: true, title: 'T', onClose: () => void n, children: [h('input', { key: 1, id: 'one' }), h('input', { key: 2, id: 'two' })] });
  };
  act(() => root.render(h(Page)));
  act(() => document.getElementById('two')!.focus());
  act(() => again(1));
  expect(id()).toBe('two');
});

it('a field with autoFocus keeps the focus, and closing gives it back to the page', () => {
  const show = (isOpen: boolean) =>
    act(() => root.render(h(Modal, { isOpen, onClose: () => {}, children: h('input', { id: 'field', autoFocus: true }) })));
  show(true);
  expect(id()).toBe('field');
  show(false);
  expect(document.activeElement).toBe(button);
});

it('Escape closes the top one only; the next Escape the one below; the page is locked until then', () => {
  const closed = vi.fn();
  const Page = () => {
    const [open, set] = useState(['lower', 'upper']);
    const one = (name: string) =>
      h(Modal, { key: name, isOpen: open.includes(name), title: name, children: h('input', { id: name }),
        onClose: () => { closed(name); set((o) => o.filter((x) => x !== name)); } });
    return h('div', null, one('lower'), one('upper'));
  };
  act(() => root.render(h(Page)));
  const ids = dialogs().map((d) => d.getAttribute('aria-labelledby')!);
  expect(new Set(ids).size).toBe(2);
  expect(ids.map((i) => document.getElementById(i)!.textContent)).toEqual(['lower', 'upper']);
  key('Escape');
  expect(closed.mock.calls).toEqual([['upper']]);
  expect(document.body.style.overflow).toBe('hidden');
  expect(dialogs()[0].contains(document.activeElement)).toBe(true);
  key('Escape');
  expect(closed.mock.calls).toEqual([['upper'], ['lower']]);
  expect([dialogs().length, document.body.style.overflow]).toEqual([0, '']);
});

it('one that ignores Escape keeps it from the one below', () => {
  const lower = vi.fn();
  act(() => root.render(h('div', null,
    h(Modal, { isOpen: true, onClose: lower, children: 'a' }),
    h(Modal, { isOpen: true, onClose: vi.fn(), closeOnEscape: false, children: 'b' }))));
  key('Escape');
  expect(lower).not.toHaveBeenCalled();
});

it('Tab goes round what can be used: not disabled, not hidden', () => {
  act(() => root.render(h(Modal, {
    isOpen: true, onClose: () => {}, showCloseButton: false,
    children: [
      h('button', { key: 0, id: 'off', disabled: true }), h('button', { key: 1, id: 'first' }), h('button', { key: 2, id: 'last' }),
      h('button', { key: 3, disabled: true }), h('div', { key: 4, hidden: true }, h('button', null)),
    ],
  })));
  act(() => document.getElementById('last')!.focus());
  expect(key('Tab').defaultPrevented).toBe(true);
  expect(id()).toBe('first');
  key('Tab', true);
  expect(id()).toBe('last');
  act(() => document.getElementById('first')!.focus());
  expect(key('Tab').defaultPrevented, 'the browser moves on by itself').toBe(false);
});

it('two open in the first render, one inside the other: the inner one is on top, for the eye and for Escape', () => {
  const closed = vi.fn();
  const Page = () => {
    const [open, set] = useState(['outer', 'inner']);
    const one = (name: string, inside?: unknown) =>
      h(Modal, { isOpen: open.includes(name), title: name, footer: inside as never, children: h('input', { id: name, autoFocus: true }),
        onClose: () => { closed(name); set((o) => o.filter((x) => x !== name)); } });
    return one('outer', one('inner'));
  };
  act(() => root.render(h(Page)));
  // Same z-index: the later one in the page covers the other.
  expect(dialogs().map((d) => d.querySelector('h2')!.textContent)).toEqual(['outer', 'inner']);
  expect(id()).toBe('inner');
  key('Escape');
  expect(closed.mock.calls).toEqual([['inner']]);
  expect(id()).toBe('outer');
  key('Escape');
  expect(closed.mock.calls).toEqual([['inner'], ['outer']]);
  expect(document.activeElement).toBe(button);
});
