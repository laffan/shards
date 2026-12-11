/**
 * A small popover menu anchored to a button: the library's ⋯ menu and the
 * like. Closes on a click outside, Escape, scroll or a resize.
 */
import { h } from './dom';
import { type IconName, icon } from './icons';

export interface MenuItem {
  label: string;
  icon?: IconName;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
  run(): void;
}

let open: { el: HTMLElement; anchor: HTMLElement; close(): void } | null = null;

export function closeMenu(): void {
  open?.close();
}

export function openMenu(anchor: HTMLElement, items: (MenuItem | null)[]): void {
  const wasThis = open?.anchor === anchor;
  closeMenu();
  if (wasThis) return;
  const el = h(
    'div',
    { class: 'menu', role: 'menu' },
    items.map((it) =>
      it
        ? h(
            'button',
            {
              type: 'button',
              role: 'menuitem',
              class: `menu-item${it.danger ? ' danger' : ''}`,
              disabled: it.disabled ?? false,
              title: it.title,
              onclick: () => {
                closeMenu();
                it.run();
              },
            },
            it.icon ? icon(it.icon) : h('span', { class: 'ico' }),
            h('span', {}, it.label),
          )
        : h('div', { class: 'menu-sep', role: 'separator' }),
    ),
  );
  document.body.append(el);
  const r = anchor.getBoundingClientRect();
  const w = el.offsetWidth;
  const ht = el.offsetHeight;
  let left = r.right - w;
  left = Math.max(6, Math.min(left, window.innerWidth - w - 6));
  let top = r.bottom + 4;
  if (top + ht > window.innerHeight - 6) top = r.top - 4 - ht;
  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(Math.max(6, top))}px`;
  anchor.setAttribute('aria-expanded', 'true');
  anchor.classList.add('active');

  const onDown = (e: PointerEvent) => {
    const t = e.target as Node;
    if (!el.contains(t) && !anchor.contains(t)) close();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      close();
      anchor.focus();
    }
  };
  const close = () => {
    el.remove();
    anchor.setAttribute('aria-expanded', 'false');
    anchor.classList.remove('active');
    document.removeEventListener('pointerdown', onDown, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', close);
    window.removeEventListener('scroll', close, true);
    if (open?.el === el) open = null;
  };
  document.addEventListener('pointerdown', onDown, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', close);
  window.addEventListener('scroll', close, true);
  open = { el, anchor, close };
  (el.querySelector('button:not(:disabled)') as HTMLButtonElement | null)?.focus({ preventScroll: true });
}
