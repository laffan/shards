/** Modal dialogs: commit, publish to GitHub, delete a project. */
import type { Project, RepoStatus } from '../backend/types';
import { button, clear, h, message } from './dom';

function modal(label: string): HTMLDialogElement {
  const d = h('dialog', { class: 'modal small', 'aria-label': label });
  document.body.append(d);
  d.addEventListener('close', () => d.remove());
  return d;
}

/** Lists what changed and asks for a message. Resolves with the message, or null. */
export function commitDialog(status: RepoStatus, suggested: string): Promise<string | null> {
  return new Promise((resolve) => {
    const d = modal('Commit');
    const msg = h('textarea', { rows: 3, 'aria-label': 'Commit message' }, suggested);
    const finish = (v: string | null) => {
      resolve(v);
      d.close();
    };
    clear(
      d,
      h('header', {}, h('h2', {}, 'Commit'), button('×', () => finish(null), { class: 'icon', 'aria-label': 'Close' })),
      h(
        'div',
        { class: 'modal-body' },
        h('p', { class: 'muted' }, `On ${status.branch}. ${status.changes.length} changed file${status.changes.length === 1 ? '' : 's'}; the site runtime is refreshed first.`),
        h('ul', { class: 'changes' }, status.changes.slice(0, 200).map((c) => h('li', { class: c.kind }, h('span', { class: 'kind' }, c.kind), c.path))),
        status.changes.length > 200 ? h('p', { class: 'muted' }, `…and ${status.changes.length - 200} more`) : null,
        msg,
        h('div', { class: 'row end' }, button('Cancel', () => finish(null)), button('Commit', () => finish(msg.value.trim() || null), { class: 'primary' })),
      ),
    );
    d.addEventListener('cancel', () => resolve(null));
    d.showModal();
    msg.focus();
    msg.select();
  });
}

export interface PublishChoice {
  kind: 'create' | 'remote';
  name: string;
  isPrivate: boolean;
  url: string;
}

/** For a project with no repository: create one on GitHub, or connect an existing one. */
export function publishDialog(project: Project, signedIn: boolean): Promise<PublishChoice | null> {
  return new Promise((resolve) => {
    const d = modal('Publish');
    const name = h('input', { type: 'text', value: project.name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, ''), 'aria-label': 'Repository name' });
    const priv = h('input', { type: 'checkbox' });
    const url = h('input', { type: 'url', placeholder: 'https://github.com/you/repository.git', 'aria-label': 'Repository URL' });
    const finish = (v: PublishChoice | null) => {
      resolve(v);
      d.close();
    };
    clear(
      d,
      h('header', {}, h('h2', {}, 'Publish'), button('×', () => finish(null), { class: 'icon', 'aria-label': 'Close' })),
      h(
        'div',
        { class: 'modal-body' },
        h('p', {}, 'This project has no GitHub repository yet.'),
        h('h3', {}, 'Make one'),
        signedIn
          ? h(
              'div',
              { class: 'form' },
              h('label', { class: 'field text' }, h('span', {}, 'Name'), name),
              h('label', { class: 'field check' }, priv, h('span', {}, 'Private (GitHub Pages on a private repository needs a paid plan)')),
              h('p', { class: 'muted small' }, 'Creates the repository under your account, pushes main, and turns on GitHub Pages for it.'),
              h('div', { class: 'row end' }, button('Create and publish', () => finish({ kind: 'create', name: name.value.trim(), isPrivate: priv.checked, url: '' }), { class: 'primary' })),
            )
          : h('p', { class: 'muted' }, 'Sign in to GitHub under Settings → Git to create one from here.'),
        h('h3', {}, 'Or use one you have'),
        h('div', { class: 'row' }, url, button('Connect', () => url.value.trim() && finish({ kind: 'remote', name: '', isPrivate: false, url: url.value.trim() }))),
      ),
    );
    d.addEventListener('cancel', () => resolve(null));
    d.showModal();
  });
}

/** Remove from the list, or also delete the folder. Resolves null when cancelled. */
export function deleteProjectDialog(project: Project): Promise<{ deleteFiles: boolean } | null> {
  return new Promise((resolve) => {
    const d = modal('Delete project');
    const files = h('input', { type: 'checkbox' });
    const finish = (v: { deleteFiles: boolean } | null) => {
      resolve(v);
      d.close();
    };
    clear(
      d,
      h('header', {}, h('h2', {}, `Delete ${project.name}?`)),
      h(
        'div',
        { class: 'modal-body' },
        h('p', {}, 'The project leaves this list. Its repository on GitHub, if it has one, is not touched.'),
        h('label', { class: 'field check' }, files, h('span', {}, `Also delete its folder (${project.path}). Only folders the editor made can be deleted; uncommitted and unpushed work is lost.`)),
        h('div', { class: 'row end' }, button('Cancel', () => finish(null)), button('Delete', () => finish({ deleteFiles: files.checked }), { class: 'danger' })),
      ),
    );
    d.addEventListener('cancel', () => resolve(null));
    d.showModal();
  });
}

/** A short notice with an optional link. */
export function notice(title: string, body: string, link?: { label: string; open: () => void }): void {
  const d = modal(title);
  clear(
    d,
    h('header', {}, h('h2', {}, title), button('×', () => d.close(), { class: 'icon', 'aria-label': 'Close' })),
    h('div', { class: 'modal-body' }, h('p', {}, body), h('div', { class: 'row end' }, link ? button(link.label, link.open) : null, button('OK', () => d.close(), { class: 'primary' }))),
  );
  d.showModal();
}

export const errorText = message;
