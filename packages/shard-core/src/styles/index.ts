/**
 * The presentation style registry: one module per style id. Specs (params,
 * labels, ranges) live in specs.ts so the recipe layer can validate without
 * loading three.js; the modules here build the actual objects.
 */
import type { MediaKind } from '../recipe/schema';
import { AUDIO_STYLES } from './audio';
import { MODEL_STYLES } from './model';
import { PHOTO_STYLES } from './photo';
import { STYLE_IDS } from './specs';
import { TEXT_STYLES } from './text';
import type { StyleModule } from './types';
import { VIDEO_STYLES } from './video';

const ALL: StyleModule[] = [...TEXT_STYLES, ...PHOTO_STYLES, ...VIDEO_STYLES, ...AUDIO_STYLES, ...MODEL_STYLES];

export const STYLES: ReadonlyMap<string, StyleModule> = new Map(ALL.map((m) => [m.spec.id, m]));

// Every spec has a module and every module a spec.
for (const id of STYLE_IDS) if (!STYLES.has(id)) throw new Error(`style ${id} has a spec but no module`);
if (STYLES.size !== STYLE_IDS.length) throw new Error('style modules and specs disagree');

export function styleModule(id: string): StyleModule {
  const m = STYLES.get(id);
  if (!m) throw new Error(`unknown style ${id}`);
  return m;
}

export function styleModulesFor(kind: MediaKind): StyleModule[] {
  return ALL.filter((m) => m.spec.kind === kind);
}

export type { StyleContext, StyleInstance, StyleModule } from './types';
