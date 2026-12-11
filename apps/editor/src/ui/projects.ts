/**
 * The projects sidebar: a left overlay, closed until asked for. A project is
 * a network of shards in its own folder and repository. New at the top,
 * settings at the bottom; rename and delete on each row.
 */
import type { Project } from '../backend/types';
import { button, clear, h } from './dom';

export interface ProjectsContext {
  projects: Project[];
  current: string | null;
  canOpenFolders: boolean;
  open(id: string): void;
  create(name: string): Promise<void>;
  openFolder(): Promise<void>;
  clone(url: string): Promise<void>;
  rename(id: string, name: string): Promise<void>;
  remove(project: Project): Promise<void>;
  settings(): void;
  close(): void;
}

export function renderProjects(root: HTMLElement, ctx: ProjectsContext): void {
  const nameInput = h('input', { type: 'text', placeholder: 'New project name', 'aria-label': 'New project name' });
  const create = async () => {
    const name = nameInput.value.trim();
    if (!name) {
      nameInput.focus();
      return;
    }
    await ctx.create(name);
    nameInput.value = '';
  };
  nameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void create();
  });
  const cloneInput = h('input', { type: 'url', placeholder: 'https://github.com/you/memories', 'aria-label': 'Repository to clone' });

  const rows = ctx.projects.map((p) => {
    const name = h('span', { class: 'name' }, p.name);
    const row = h(
      'li',
      { class: p.id === ctx.current ? 'current' : '' },
      h('button', { type: 'button', class: 'open', onclick: () => ctx.open(p.id), title: p.path }, name, h('small', {}, p.path)),
      h(
        'div',
        { class: 'row-actions' },
        button('Rename', () => {
          const input = h('input', { type: 'text', value: p.name, 'aria-label': 'Project name' });
          const done = async (save: boolean) => {
            if (save && input.value.trim() && input.value.trim() !== p.name) await ctx.rename(p.id, input.value.trim());
            else renderProjects(root, ctx);
          };
          input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') void done(true);
            if (e.key === 'Escape') void done(false);
          });
          input.addEventListener('blur', () => void done(true));
          row.querySelector('.open')!.replaceWith(input);
          input.focus();
          input.select();
        }),
        button('Delete', () => void ctx.remove(p), { class: 'danger' }),
      ),
    );
    return row;
  });

  clear(
    root,
    h(
      'header',
      {},
      h('h2', {}, 'Projects'),
      button('×', () => ctx.close(), { class: 'icon', 'aria-label': 'Close' }),
    ),
    h('div', { class: 'new-project' }, nameInput, button('Add', () => void create(), { class: 'primary' })),
    h(
      'div',
      { class: 'row' },
      ctx.canOpenFolders ? button('Open folder…', () => void ctx.openFolder()) : null,
      h(
        'details',
        { class: 'clone' },
        h('summary', {}, 'Clone…'),
        h('div', { class: 'row' }, cloneInput, button('Clone', () => cloneInput.value.trim() && void ctx.clone(cloneInput.value.trim()))),
      ),
    ),
    h('ul', { class: 'project-list' }, rows.length ? rows : h('li', { class: 'muted' }, 'No projects yet. Name one above.')),
    h('footer', {}, button('Settings', () => ctx.settings(), { class: 'settings-button' })),
  );
}
