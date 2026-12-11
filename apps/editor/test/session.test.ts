import { RECIPE_SCHEMA, addItem, newRecipe, serializeRecipe } from '@shards/core';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Backend, LibraryEntry, Project } from '../src/backend/types';
import { Session } from '../src/session';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const file = (hash: string, name: string): LibraryEntry => ({ hash, name, kind: 'photo', ext: 'jpg', size: 10, path: `library/files/${hash.slice(0, 16)}.jpg`, addedAt: 0 });
const asset = (f: LibraryEntry) => ({ kind: 'photo' as const, path: `../../${f.path}`, name: f.name, hash: f.hash, meta: {} });

/** Just enough of a backend for a session: files in a map. */
function fakeBackend(files: Map<string, string>, removed: string[]): Backend {
  const stub: Partial<Backend> = {
    kind: 'mock',
    previewUrl: async () => ({ base: 'http://x/', projectUrl: 'http://x/' }),
    readText: async (_id, path) => files.get(path) ?? null,
    writeText: async (_id, path, text) => void files.set(path, text),
    remove: async (_id, path) => void files.delete(path),
    libraryRemove: async (_id, hash) => {
      removed.push(hash);
      const index = JSON.parse(files.get('library/index.json')!);
      index.files = index.files.filter((f: LibraryEntry) => f.hash !== hash);
      files.set('library/index.json', JSON.stringify(index));
    },
  };
  return stub as Backend;
}

describe('removing a file from the library', () => {
  beforeAll(() => {
    // The session schedules saves with window timers.
    (globalThis as { window?: unknown }).window ??= globalThis;
  });

  async function open() {
    const fa = file(A, 'a.jpg');
    const fb = file(B, 'b.jpg');
    let one = newRecipe('one', 'One', 1);
    one = addItem(one, 'pa', asset(fa));
    one = addItem(one, 'pb', asset(fb));
    one = addItem(one, 'pa', asset(fa));
    let two = newRecipe('two', 'Two', 2);
    two = addItem(two, 'pa', asset(fa));
    let three = newRecipe('three', 'Three', 3);
    three = addItem(three, 'pb', asset(fb));
    const files = new Map<string, string>([
      ['shards/index.json', JSON.stringify({ schema: 'shards.index/1', default: 'one', shards: [{ id: 'one', title: 'One' }, { id: 'two', title: 'Two' }, { id: 'three', title: 'Three' }] })],
      ['shards/one/recipe.json', serializeRecipe(one)],
      ['shards/two/recipe.json', serializeRecipe(two)],
      ['shards/three/recipe.json', serializeRecipe(three)],
      ['library/index.json', JSON.stringify({ schema: 'shards.library/1', files: [fa, fb] })],
    ]);
    const removed: string[] = [];
    const project: Project = { id: 'p', name: 'p', path: '/p', createdAt: 0 };
    const session = await Session.open(fakeBackend(files, removed), project, () => {});
    return { session, files, removed };
  }

  it('lists the shards a file is in, with how many items show it', async () => {
    const { session } = await open();
    expect(session.recipes.size).toBe(3);
    expect(session.shardsUsing(A)).toEqual([
      { id: 'one', title: 'One', count: 2 },
      { id: 'two', title: 'Two', count: 1 },
    ]);
    expect(session.shardsUsing(B).map((u) => u.id)).toEqual(['one', 'three']);
  });

  it('takes it out of every shard, saves them, then deletes the file', async () => {
    const { session, files, removed } = await open();
    // An undo step that still holds the file.
    const one = session.recipes.get('one')!;
    session.update('one', { ...one, title: 'One, renamed' });
    const changed = await session.removeFromLibrary(A);
    expect(changed).toEqual(['one', 'two']);
    expect(removed).toEqual([A]);
    expect(session.library.map((f) => f.hash)).toEqual([B]);
    expect(session.shardsUsing(A)).toEqual([]);
    for (const id of ['one', 'two']) {
      const saved = JSON.parse(files.get(`shards/${id}/recipe.json`)!);
      expect(saved.schema).toBe(RECIPE_SCHEMA);
      expect(Object.values(saved.assets).some((a) => (a as { hash?: string }).hash === A)).toBe(false);
    }
    expect(session.recipes.get('one')!.items).toHaveLength(1);
    expect(session.recipes.get('two')!.items).toHaveLength(0);
    // The other file and the other shard are untouched.
    expect(session.recipes.get('three')!.items).toHaveLength(1);
    // Undo cannot bring the file back.
    const back = session.undoStep('one', 'undo');
    expect(back?.title).toBe('One');
    expect(back?.items.some((i) => back.assets[i.asset]?.hash === A)).toBe(false);
  });
});
