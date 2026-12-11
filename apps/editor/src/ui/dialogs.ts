/** Modal dialogs: commit, publish to GitHub, delete a project. */
import type { Project, RepoStatus } from '../backend/types';
import { button, clear, h, iconButton, message, switchWrap } from './dom';

function modal(label: string): HTMLDialogElement {
  const d = h('dialog', { class: 'modal', 'aria-label': label });
  document.body.append(d);
  d.addEventListener('close', () => d.remove());
  return d;
}

function head(title: string, close?: () => void): HTMLElement {
  return h('header', { class: 'modal-head' }, h('h2', {}, title), close ? iconButton('close', 'Close', close) : null);
}

const KIND_LETTER: Record<string, string> = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R', typechange: 'T', conflicted: '!' };

/** Lists what changed and asks for a message. Resolves with the message, or null. */
export function commitDialog(status: RepoStatus, suggested: string): Promise<string | null> {
  return new Promise((resolve) => {
    const d = modal('Commit');
    const msg = h('textarea', { rows: 3, 'aria-label': 'Commit message' }, suggested);
    const finish = (v: string | null) => {
      resolve(v);
      d.close();
    };
    msg.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) finish(msg.value.trim() || null);
    });
    const n = status.changes.length;
    clear(
      d,
      head('Commit changes', () => finish(null)),
      h(
        'div',
        { class: 'modal-body' },
        h('p', { class: 'muted' }, `${n} changed file${n === 1 ? '' : 's'} on ${status.branch}. The site runtime is refreshed first.`),
        h(
          'ul',
          { class: 'changes' },
          status.changes.slice(0, 200).map((c) => h('li', { class: c.kind, title: c.kind }, h('span', { class: 'kind' }, KIND_LETTER[c.kind] ?? '·'), h('span', { class: 'path' }, c.path))),
        ),
        n > 200 ? h('p', { class: 'muted small' }, `…and ${n - 200} more`) : null,
        h('span', { class: 'muted small' }, 'Message'),
        msg,
      ),
      h('footer', { class: 'modal-foot' }, h('span', { class: 'muted small' }, '⌘↵ to commit'), h('span', { class: 'spacer' }), button('Cancel', () => finish(null)), button('Commit', () => finish(msg.value.trim() || null), { class: 'primary' }, 'commit')),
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
    const name = h('input', { type: 'text', value: project.name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, ''), 'aria-label': 'Repository name', spellcheck: false });
    const priv = h('input', { type: 'checkbox' });
    const url = h('input', { type: 'url', placeholder: 'https://github.com/you/repository.git', 'aria-label': 'Repository URL' });
    const finish = (v: PublishChoice | null) => {
      resolve(v);
      d.close();
    };
    clear(
      d,
      head('Publish to GitHub', () => finish(null)),
      h(
        'div',
        { class: 'modal-body' },
        h('p', { class: 'muted' }, 'This project has no GitHub repository yet. Its site is published by GitHub Pages from main.'),
        h('h3', {}, 'Make a repository'),
        signedIn
          ? h(
              'div',
              { class: 'option-card' },
              h('label', { class: 'field text' }, h('span', {}, 'Name'), name),
              h('label', { class: 'field check' }, h('span', {}, 'Private repository'), switchWrap(priv)),
              h('p', { class: 'muted small' }, 'Creates the repository under your account, pushes main and turns on GitHub Pages. Pages on a private repository needs a paid plan.'),
              h('div', { class: 'row end' }, button('Create and publish', () => finish({ kind: 'create', name: name.value.trim(), isPrivate: priv.checked, url: '' }), { class: 'primary' }, 'upload')),
            )
          : h('div', { class: 'option-card' }, h('p', { class: 'muted' }, 'Sign in to GitHub under Settings → Git to create one from here.')),
        h('h3', {}, 'Or use one you have'),
        h('div', { class: 'option-card' }, h('div', { class: 'row' }, url, button('Connect', () => url.value.trim() && finish({ kind: 'remote', name: '', isPrivate: false, url: url.value.trim() }), {}, 'link'))),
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
      head(`Delete “${project.name}”?`),
      h(
        'div',
        { class: 'modal-body' },
        h('p', {}, 'The project leaves this list. Its repository on GitHub, if it has one, is not touched.'),
        h(
          'div',
          { class: 'option-card' },
          h('label', { class: 'field check' }, h('span', {}, 'Also delete its folder'), switchWrap(files)),
          h('p', { class: 'muted small' }, `${project.path}. Only folders the editor made can be deleted; uncommitted and unpushed work is lost.`),
        ),
      ),
      h('footer', { class: 'modal-foot' }, button('Cancel', () => finish(null)), button('Delete', () => finish({ deleteFiles: files.checked }), { class: 'primary danger-fill' }, 'trash')),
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
    head(title, () => d.close()),
    h('div', { class: 'modal-body' }, h('p', {}, body)),
    h('footer', { class: 'modal-foot' }, link ? button(link.label, link.open, {}, 'external') : null, button('OK', () => d.close(), { class: 'primary' })),
  );
  d.showModal();
}

export const errorText = message;
