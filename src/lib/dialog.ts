import { createContext, useEffect, useRef, type RefObject } from 'react';

/**
 * What makes a box on top of the page a dialog, for Modal and LoginModal:
 * Escape closes the top one only, Tab stays in the top one, and when it closes
 * the focus goes back to where it came from. After cloistr-tasks' lib/dialog.js.
 */
interface Layer {
  box: RefObject<HTMLElement | null>;
  /** Null: Escape does nothing, and does not reach a dialog below either. */
  onEscape: RefObject<(() => void) | null>;
}

/**
 * For what is inside a dialog: is that dialog on the page and in `open` yet?
 * React puts an inner one there before the one around it, so of two that open
 * in the same render the outer one covered the inner. The inner one waits.
 */
export const DialogAround = createContext(true);

/** The open dialogs, the top one last. */
const open: Layer[] = [];
const top = () => open[open.length - 1];

const STOPS = 'a[href], button, input, select, textarea, summary, [contenteditable="true"], [tabindex]';
const canStop = (el: HTMLElement) =>
  el.tabIndex >= 0 &&
  !el.matches(':disabled') &&
  !el.closest('[hidden], [inert]') &&
  // Not in every browser of the last years; without it a hidden one counts.
  (el.checkVisibility?.({ visibilityProperty: true }) ?? true);

const nowhere = () => !document.activeElement || document.activeElement === document.body;

function onKeyDown(e: KeyboardEvent) {
  const layer = top();
  if (!layer || e.defaultPrevented) return;
  if (e.key === 'Escape' && !e.isComposing) {
    if (!layer.onEscape.current) return;
    e.preventDefault();
    layer.onEscape.current();
  } else if (e.key === 'Tab' && layer.box.current) {
    keepInside(e, layer.box.current);
  }
}

function keepInside(e: KeyboardEvent, box: HTMLElement) {
  const at = document.activeElement as HTMLElement | null;
  const inside = !!at && box.contains(at);
  // An app's own dialog or menu on top of this one looks after itself.
  const other = inside ? null : at?.closest('[role="dialog"], [role="menu"]');
  if (other && !other.contains(box) && !open.some((l) => l.box.current && other.contains(l.box.current))) return;

  const stops = [...box.querySelectorAll<HTMLElement>(STOPS)].filter(canStop);
  const ahead = e.shiftKey ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
  if (inside && at !== box && stops.some((el) => el !== at && at!.compareDocumentPosition(el) & ahead)) return;
  if (at === box && !e.shiftKey && stops.length) return; // the browser goes to the first one
  e.preventDefault();
  (stops[e.shiftKey ? stops.length - 1 : 0] ?? box).focus();
}

/**
 * `box` is the element that holds the dialog, with tabIndex -1. `onEscape` may
 * be a new function in every render: that must not touch the focus.
 */
export function useDialog(box: RefObject<HTMLElement | null>, isOpen: boolean, onEscape: (() => void) | null): void {
  const escape = useRef(onEscape);
  escape.current = onEscape;
  const from = useRef<Element | null>(null);
  const wasOpen = useRef(false);
  // While rendering: autoFocus moves the focus before any effect runs.
  if (isOpen && !wasOpen.current && typeof document !== 'undefined') from.current = document.activeElement;
  wasOpen.current = isOpen;

  useEffect(() => {
    if (!isOpen) return;
    const layer: Layer = { box, onEscape: escape };
    if (open.length === 0) document.addEventListener('keydown', onKeyDown);
    open.push(layer);
    // A field with autoFocus has it already, and keeps it.
    if (!box.current?.contains(document.activeElement)) box.current?.focus();
    return () => {
      open.splice(open.indexOf(layer), 1);
      if (open.length === 0) document.removeEventListener('keydown', onKeyDown);
      // Already somewhere else, such as in the dialog that opened in its place.
      if (!nowhere() && !box.current?.contains(document.activeElement)) return;
      const back = from.current as HTMLElement | null;
      const below = top()?.box.current;
      // Not behind a dialog that is still open.
      if (back?.isConnected && back !== document.body && (!below || below.contains(back))) back.focus();
      else below?.focus();
    };
  }, [isOpen, box]);

  // What had the focus went away (a button that turned into "Loading...").
  useEffect(() => {
    if (isOpen && box.current && top()?.box === box && nowhere()) box.current.focus();
  });
}
