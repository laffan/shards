import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { kindOf } from '../src/backend/types';

/** The extensions Rust's `kind_of` accepts, read from its source. */
function rustKinds(): Map<string, string> {
  const src = readFileSync(new URL('../src-tauri/src/projects.rs', import.meta.url), 'utf8');
  const body = src.slice(src.indexOf('pub fn kind_of'));
  const kinds = new Map<string, string>();
  for (const arm of body.slice(0, body.indexOf('_ =>')).matchAll(/((?:"\w+"\s*\|?\s*)+)=>\s*"(\w+)"/g)) {
    for (const ext of arm[1].matchAll(/"(\w+)"/g)) kinds.set(ext[1], arm[2]);
  }
  return kinds;
}

describe('the kind of a dropped file', () => {
  it('matches what the app will import', () => {
    const kinds = rustKinds();
    expect(kinds.size).toBeGreaterThan(20);
    for (const [ext, kind] of kinds) expect(kindOf(`file.${ext}`), ext).toBe(kind);
    expect(kindOf('notes.psd')).toBeNull();
  });

  it('reads the last extension, in any case', () => {
    expect(kindOf('Holiday.Clip.MOV')).toBe('video');
    expect(kindOf('archive.tar.gz')).toBeNull();
    expect(kindOf('README')).toBeNull();
  });
});
