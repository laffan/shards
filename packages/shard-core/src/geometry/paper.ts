/**
 * Torn paper: how a print is divided into pieces. The division is a Voronoi
 * partition of the image's UV square around seeded sites; the jagged edges
 * themselves are drawn per pixel in the material (tsl/torn.ts), which tests
 * each fragment against the same sites with a noisy distance.
 */
import { type Rng, createRng } from '../random';

export interface Piece {
  /** The Voronoi site, in UV. */
  site: [number, number];
  /** UV bounds of the piece's cell, padded for the jagged edge. */
  min: [number, number];
  max: [number, number];
  /** How far it drifts and turns away from where it was torn. */
  offset: [number, number, number];
  rotation: number;
  /** Curl direction and amount for this piece. */
  curl: number;
}

/**
 * Sites spread by a jittered grid, so pieces are of similar size and no piece
 * is a sliver. `count` is clamped to 1..24 (the shader's site array).
 */
export function tearPieces(seed: number, count: number, spread: number, curl: number): Piece[] {
  const n = Math.max(1, Math.min(24, Math.round(count)));
  const rng = createRng(seed);
  const sites: [number, number][] = [];
  const cols = Math.ceil(Math.sqrt(n));
  const rows = Math.ceil(n / cols);
  const cells: [number, number][] = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) cells.push([c, r]);
  shuffle(cells, rng);
  for (let i = 0; i < n; i++) {
    const [c, r] = cells[i];
    sites.push([(c + 0.15 + 0.7 * rng.next()) / cols, (r + 0.15 + 0.7 * rng.next()) / rows]);
  }
  // Cell bounds by sampling: exact enough, and the padding covers the jag.
  const S = 64;
  const min = sites.map(() => [1, 1] as [number, number]);
  const max = sites.map(() => [0, 0] as [number, number]);
  for (let y = 0; y <= S; y++) {
    for (let x = 0; x <= S; x++) {
      const u = x / S;
      const v = y / S;
      let best = 0;
      let bd = Infinity;
      for (let i = 0; i < n; i++) {
        const d = (u - sites[i][0]) ** 2 + (v - sites[i][1]) ** 2;
        if (d < bd) {
          bd = d;
          best = i;
        }
      }
      min[best][0] = Math.min(min[best][0], u);
      min[best][1] = Math.min(min[best][1], v);
      max[best][0] = Math.max(max[best][0], u);
      max[best][1] = Math.max(max[best][1], v);
    }
  }
  const pad = 0.05;
  return sites.map((site, i) => {
    const centre: [number, number] = [(min[i][0] + max[i][0]) / 2 - 0.5, (min[i][1] + max[i][1]) / 2 - 0.5];
    const away = Math.hypot(centre[0], centre[1]) || 1;
    return {
      site,
      min: [Math.max(0, min[i][0] - pad), Math.max(0, min[i][1] - pad)],
      max: [Math.min(1, max[i][0] + pad), Math.min(1, max[i][1] + pad)],
      offset: [
        (centre[0] / away) * spread * rng.range(0.05, 0.4) + rng.gauss() * spread * 0.04,
        (centre[1] / away) * spread * rng.range(0.05, 0.4) + rng.gauss() * spread * 0.04,
        rng.range(-1, 1) * spread * 0.25,
      ],
      rotation: rng.gauss() * spread * 0.35,
      curl: rng.range(0.3, 1) * curl * rng.sign(),
    } satisfies Piece;
  });
}

function shuffle<T>(list: T[], rng: Rng): void {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(rng.next() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
}
