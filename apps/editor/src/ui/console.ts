/**
 * The bottom console: what the backend and the intake pipeline report, as
 * lines, and long-running steps as progress bars (the Processes tab).
 */
import type { LogEvent } from '../backend/types';
import { button, clear, h, iconButton } from './dom';

const MAX_LINES = 1000;

export class Console {
  private lines: (LogEvent & { time: number })[] = [];
  private tasks = new Map<string, NonNullable<LogEvent['progress']> & { source: string }>();
  private extra = new Map<string, string>();
  private tab: 'log' | 'processes' = 'log';
  private unseenErrors = 0;
  private filter: 'all' | 'warn' = 'all';

  constructor(
    private readonly root: HTMLElement,
    private readonly badge: HTMLElement,
    private readonly isOpen: () => boolean,
  ) {
    this.render();
  }

  add(e: LogEvent): void {
    if (e.progress) {
      if (e.progress.done) this.tasks.delete(e.progress.task);
      else this.tasks.set(e.progress.task, { ...e.progress, source: e.source });
      if (this.tab === 'processes') this.render();
      this.updateBadge();
      return;
    }
    this.lines.push({ ...e, time: Date.now() });
    if (this.lines.length > MAX_LINES) this.lines.splice(0, this.lines.length - MAX_LINES);
    if (e.level === 'error' && !this.isOpen()) this.unseenErrors++;
    this.render();
  }

  /** A process the frontend runs (an analysis), shown until `done`. */
  process(id: string, label: string | null): void {
    if (label) this.extra.set(id, label);
    else this.extra.delete(id);
    this.updateBadge();
    if (this.tab === 'processes') this.render();
  }

  opened(): void {
    this.unseenErrors = 0;
    this.updateBadge();
  }

  private updateBadge(): void {
    const running = this.tasks.size + this.extra.size;
    this.badge.textContent = this.unseenErrors ? `${this.unseenErrors} error${this.unseenErrors > 1 ? 's' : ''}` : running ? `${running} running` : '';
    this.badge.className = `badge${this.unseenErrors ? ' error' : running ? ' busy' : ''}`;
  }

  render(): void {
    const tabs = h(
      'div',
      { class: 'console-tabs', role: 'tablist' },
      button('Log', () => this.show('log'), { role: 'tab', 'aria-selected': this.tab === 'log', class: this.tab === 'log' ? 'on' : '' }),
      button(`Processes${this.tasks.size + this.extra.size ? ` (${this.tasks.size + this.extra.size})` : ''}`, () => this.show('processes'), {
        role: 'tab',
        'aria-selected': this.tab === 'processes',
        class: this.tab === 'processes' ? 'on' : '',
      }),
      h('span', { class: 'spacer' }),
      this.tab === 'log'
        ? button(
            'Warnings only',
            () => {
              this.filter = this.filter === 'all' ? 'warn' : 'all';
              this.render();
            },
            { class: this.filter === 'warn' ? 'on' : '', 'aria-pressed': String(this.filter === 'warn'), title: 'Show only warnings and errors' },
          )
        : null,
      this.tab === 'log'
        ? iconButton('trash', 'Clear the log', () => {
            this.lines = [];
            this.render();
          })
        : null,
    );
    const shown = this.lines.filter((l) => this.filter === 'all' || l.level === 'warn' || l.level === 'error');
    const body =
      this.tab === 'log'
        ? h(
            'ol',
            { class: 'console-lines' },
            shown.length ? null : h('li', { class: 'console-empty' }, this.filter === 'all' ? 'Nothing logged yet.' : 'No warnings or errors.'),
            shown
              .map((l) =>
                h(
                  'li',
                  { class: l.level },
                  h('time', {}, new Date(l.time).toLocaleTimeString()),
                  h('span', { class: 'source' }, l.source),
                  h('span', { class: 'msg' }, l.message),
                ),
              ),
          )
        : h(
            'ul',
            { class: 'console-tasks' },
            [...this.extra.entries()].map(([, label]) => h('li', {}, h('span', {}, label), h('progress', {}))),
            [...this.tasks.values()].map((t) =>
              h('li', {}, h('span', {}, `${t.source}: ${t.label}`), h('progress', { max: t.total || 1, value: t.current }), h('span', { class: 'muted' }, t.total ? `${t.current} / ${t.total} ${t.unit}` : '')),
            ),
            this.tasks.size + this.extra.size === 0 ? h('li', { class: 'muted' }, 'Nothing running.') : null,
          );
    clear(this.root, tabs, body);
    const list = this.root.querySelector('.console-lines');
    if (list) list.scrollTop = list.scrollHeight;
  }

  private show(tab: 'log' | 'processes'): void {
    this.tab = tab;
    this.render();
  }
}
