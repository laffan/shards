/**
 * The projects sidebar: a left overlay, closed until asked for. A project is
 * a network of shards in its own folder and repository. New at the top,
 * settings at the bottom; rename and delete on each row.
 */
import type { Project } from '../backend/types';
import { button, clear, h, iconButton } from './dom';
import { icon } from './icons';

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
  const cloneGo = () => cloneInput.value.trim() && void ctx.clone(cloneInput.value.trim());
  cloneInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') cloneGo();
  });
  const cloneForm = h('div', { class: 'clone-form', hidden: true }, cloneInput, button('Clone', cloneGo));
  const cloneToggle = button(
    'Clone…',
    () => {
      cloneForm.hidden = !cloneForm.hidden;
      cloneToggle.classList.toggle('on', !cloneForm.hidden);
      if (!cloneForm.hidden) cloneInput.focus();
    },
    { class: 'ghost small', title: 'Clone a project repository from GitHub' },
    'download',
  );

  const rows = ctx.projects.map((p) => {
    const row = h(
      'li',
      { class: p.id === ctx.current ? 'current' : '' },
      h(
        'button',
        { type: 'button', class: 'row-open', onclick: () => ctx.open(p.id), title: p.path },
        h('span', { class: 'tile' }, icon('folder')),
        h('span', { class: 'row-text' }, h('span', { class: 'row-title' }, p.name), h('span', { class: 'row-meta' }, p.path)),
      ),
      h(
        'div',
        { class: 'row-actions' },
        iconButton('edit', 'Rename', () => {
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
          row.classList.add('renaming');
          row.replaceChildren(input);
          input.focus();
          input.select();
        }),
        iconButton('trash', 'Delete', () => void ctx.remove(p), { class: 'danger' }),
      ),
    );
    return row;
  });

  clear(
    root,
    h('header', { class: 'drawer-head' }, h('h2', {}, 'Projects'), iconButton('close', 'Close', () => ctx.close())),
    h('div', { class: 'drawer-new' }, nameInput, button('Add', () => void create(), { class: 'primary' }, 'plus')),
    h(
      'div',
      { class: 'drawer-actions' },
      ctx.canOpenFolders ? button('Open folder…', () => void ctx.openFolder(), { class: 'ghost small', title: 'Open a project folder on this computer' }, 'folder') : null,
      cloneToggle,
    ),
    cloneForm,
    h('div', { class: 'drawer-label' }, rows.length ? `${rows.length} project${rows.length === 1 ? '' : 's'}` : 'Projects'),
    rows.length ? h('ul', { class: 'project-list' }, rows) : h('div', { class: 'list-empty' }, icon('folder'), h('span', {}, 'No projects yet. Name one above.')),
    h('footer', { class: 'drawer-foot' }, button('Settings', () => ctx.settings(), { class: 'ghost' }, 'settings')),
  );
}
