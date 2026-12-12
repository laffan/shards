/**
 * The network: the project's shards as a map laid over the viewport, joined
 * by loose strands. Drag a shard to move it (its place is saved in
 * `shards/index.json`, and the site's map uses the same places); click one,
 * or press Enter on it, to open it.
 */
import { type MapPoint, NetworkMap, type ShardIndex } from '@shards/core';
import { button, h, iconButton } from './dom';
import { icon } from './icons';

export interface NetworkHost {
  root: HTMLElement;
  toolbar: HTMLElement;
  index(): ShardIndex | null;
  current(): string | null;
  open(id: string): void;
  move(places: Record<string, MapPoint>): void;
  /** Called as the map opens: other viewport panels close. */
  opening?(): void;
}

export class NetworkOverlay {
  private readonly button: HTMLButtonElement;
  private readonly overlay: HTMLElement;
  private readonly map: NetworkMap;
  private readonly hint: HTMLElement;
  private isOpen = false;

  constructor(private readonly host: NetworkHost) {
    this.button = h(
      'button',
      { type: 'button', id: 'network-btn', title: 'The network of shards (N)', 'aria-pressed': 'false' },
      icon('network'),
      h('span', {}, 'Network'),
    );
    this.button.onclick = () => this.toggle();
    host.toolbar.append(this.button);

    this.hint = h('p', { class: 'network-hint' });
    const body = h('div', { class: 'network-map' });
    this.overlay = h(
      'div',
      { class: 'network-overlay', hidden: true, role: 'dialog', 'aria-label': 'Network of shards' },
      h('header', {}, this.hint, button('Fit', () => this.map.fit(), { title: 'Frame every shard' }), iconButton('close', 'Close the network (Esc)', () => this.toggle(false))),
      body,
    );
    host.root.append(this.overlay);
    this.map = new NetworkMap({
      container: body,
      editable: true,
      onOpen: (id) => {
        this.toggle(false);
        host.open(id);
      },
      onMove: (places) => host.move(places),
    });
    this.map.element.style.position = 'absolute';
    this.map.element.style.inset = '0';

    window.addEventListener(
      'keydown',
      (e) => {
        const typing = (e.target as HTMLElement).closest('input, textarea, select, [contenteditable]');
        if (e.key === 'Escape' && this.isOpen) {
          e.stopPropagation();
          this.toggle(false);
        } else if (!typing && !e.metaKey && !e.ctrlKey && !e.altKey && (e.key === 'n' || e.key === 'N') && host.index()) {
          e.preventDefault();
          this.toggle();
        }
      },
      true,
    );
  }

  get open(): boolean {
    return this.isOpen;
  }

  toggle(open = !this.isOpen): void {
    if (open === this.isOpen) return;
    if (open) this.host.opening?.();
    this.isOpen = open;
    this.overlay.hidden = !open;
    this.button.setAttribute('aria-pressed', String(open));
    this.host.root.classList.toggle('network-open', open);
    this.map.show(open);
    if (open) {
      this.refresh();
      this.map.fit();
      this.map.focusCurrent();
    } else if (this.overlay.contains(document.activeElement)) {
      this.button.focus();
    }
  }

  /** Show the project's shards as they are now (after any change). */
  refresh(): void {
    if (!this.isOpen) return;
    const index = this.host.index();
    if (!index) return this.toggle(false);
    this.map.set(index, this.host.current());
    const n = index.shards.length;
    this.hint.textContent =
      n < 2 ? 'One shard so far: add more and they join up here.' : 'Drag a shard to move it; nearby shards are joined by strands. Click one to open it.';
  }
}
