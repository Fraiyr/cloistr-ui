// @vitest-environment jsdom
/** Menus as assistive technology finds them. Found by cloistr-stash. */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createElement as h, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AppShell } from './AppShell.js';
import { accountMenuLabel } from './UserMenu.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
beforeEach(() => {
  window.matchMedia = ((q: string) => ({ matches: true, media: q, addEventListener() {}, removeEventListener() {} })) as never;
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
});

it('the menu bar holds menu items, and nothing between them has a meaning', () => {
  const menu = [
    { label: 'File', items: [{ label: 'New', onSelect() {} }] },
    { label: 'Edit', items: [{ label: 'Undo', onSelect() {} }] },
  ];
  act(() => root.render(h(AppShell, { serviceId: 'stash', menu, children: null } as never)));
  const bar = document.querySelector('[role=menubar]')!;
  expect([...bar.children].map((c) => c.getAttribute('role'))).toEqual(['none', 'none']);
  const items = [...bar.querySelectorAll<HTMLElement>(':scope > [role=none] > [role=menuitem]')];
  expect(items.map((e) => e.textContent)).toEqual(['File', 'Edit']);
  act(() => items[0].click());
  expect(items[0].getAttribute('aria-expanded')).toBe('true');
  expect(bar.querySelector('[role=menu] [role=menuitem]')!.textContent).toContain('New');
});

it('the account button is named with the letters it shows', () => {
  expect(accountMenuLabel('bob@example.org', '90')).toBe('Account menu for bob@example.org (90)');
  // Already in the name: said once.
  expect(accountMenuLabel('anna@example.org', 'AN')).toBe('Account menu for anna@example.org');
  expect(accountMenuLabel('908fd871...1234', '90')).toBe('Account menu for 908fd871...1234');
});

it('the footer of a window follows its rounded corners', () => {
  const css = readFileSync('src/styles/components.css', 'utf8');
  expect(/\.cloistr-modal-footer \{([^}]*)\}/.exec(css)![1]).toMatch(/border-radius: 0 0 /);
});
