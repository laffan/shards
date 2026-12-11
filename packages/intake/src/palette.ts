/**
 * Palettes measured from pixels (photos, video frames, renders of a model),
 * and how alike two palettes are.
 *
 * Extraction is k-means in CIELAB with a seeded k-means++ start, so the same
 * pixels always give the same palette. Pixels are sampled on a fixed grid;
 * transparent pixels (the background of a model's renders) are skipped.
 */
import { createRng } from '@shards/core/random';
import { type Lab, deltaE2000, hexToLab, labToHex, rgbToLab } from './color';
import type { Swatch } from './schema';

export interface PixelData {
  /** RGBA, 4 bytes a pixel, row-major. */
  data: ArrayLike<number>;
  width: number;
  height: number;
}

export interface PaletteOptions {
  /** Most swatches returned (fewer when colours merge). */
  count?: number;
  /** Most pixels sampled across all images. */
  samples?: number;
  seed?: number;
  /** Clusters closer than this ΔE00 are merged. */
  merge?: number;
  /** Swatches covering less than this fraction are dropped. */
  minWeight?: number;
}

/** Sample Lab colours from one or more images on a regular grid. */
export function samplePixels(images: PixelData[], samples = 6000): Lab[] {
  const total = images.reduce((n, im) => n + im.width * im.height, 0);
  if (total === 0) return [];
  const stride = Math.max(1, Math.sqrt(total / samples));
  const out: Lab[] = [];
  for (const im of images) {
    for (let y = stride / 2; y < im.height; y += stride) {
      for (let x = stride / 2; x < im.width; x += stride) {
        const i = (Math.floor(y) * im.width + Math.floor(x)) * 4;
        if (im.data[i + 3] < 128) continue;
        out.push(rgbToLab([im.data[i], im.data[i + 1], im.data[i + 2]]));
      }
    }
  }
  return out;
}

/** The dominant colours of the images, heaviest first. */
export function extractPalette(images: PixelData | PixelData[], options: PaletteOptions = {}): Swatch[] {
  const list = Array.isArray(images) ? images : [images];
  return paletteFromLab(samplePixels(list, options.samples ?? 6000), options);
}

export function paletteFromLab(points: Lab[], options: PaletteOptions = {}): Swatch[] {
  const k = Math.min(options.count ?? 6, points.length);
  if (k === 0) return [];
  const rng = createRng(options.seed ?? 0x5eed);
  const dist2 = (p: Lab, q: Lab) => (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2;

  // k-means++: each new centre is drawn in proportion to squared distance from the nearest one.
  const centres: Lab[] = [points[Math.floor(rng.next() * points.length)]];
  const nearest = points.map((p) => dist2(p, centres[0]));
  while (centres.length < k) {
    const sum = nearest.reduce((a, b) => a + b, 0);
    if (sum === 0) break;
    let r = rng.next() * sum;
    let pick = 0;
    for (; pick < points.length - 1; pick++) {
      r -= nearest[pick];
      if (r <= 0) break;
    }
    const c = points[pick];
    centres.push([...c] as Lab);
    for (let i = 0; i < points.length; i++) nearest[i] = Math.min(nearest[i], dist2(points[i], c));
  }

  // Lloyd iterations (Euclidean Lab is close enough to ΔE00 for clustering).
  const assign = new Int32Array(points.length);
  for (let iter = 0; iter < 16; iter++) {
    let moved = 0;
    for (let i = 0; i < points.length; i++) {
      let best = 0;
      let bestD = Infinity;
      for (let c = 0; c < centres.length; c++) {
        const d = dist2(points[i], centres[c]);
        if (d < bestD) {
          bestD = d;
          best = c;
        }
      }
      if (assign[i] !== best) moved++;
      assign[i] = best;
    }
    const sums = centres.map(() => [0, 0, 0, 0]);
    for (let i = 0; i < points.length; i++) {
      const s = sums[assign[i]];
      s[0] += points[i][0];
      s[1] += points[i][1];
      s[2] += points[i][2];
      s[3]++;
    }
    sums.forEach((s, c) => {
      if (s[3] > 0) centres[c] = [s[0] / s[3], s[1] / s[3], s[2] / s[3]];
    });
    if (iter > 0 && moved === 0) break;
  }

  let clusters = centres.map((lab, c) => ({ lab, n: 0, index: c }));
  for (let i = 0; i < points.length; i++) clusters[assign[i]].n++;
  clusters = clusters.filter((c) => c.n > 0).sort((a, b) => b.n - a.n || a.index - b.index);

  // Merge near-duplicates into the heavier cluster.
  const mergeAt = options.merge ?? 7;
  const kept: { lab: Lab; n: number }[] = [];
  for (const c of clusters) {
    const into = kept.find((k2) => deltaE2000(k2.lab, c.lab) < mergeAt);
    if (into) {
      const n = into.n + c.n;
      into.lab = [
        (into.lab[0] * into.n + c.lab[0] * c.n) / n,
        (into.lab[1] * into.n + c.lab[1] * c.n) / n,
        (into.lab[2] * into.n + c.lab[2] * c.n) / n,
      ];
      into.n = n;
    } else kept.push({ lab: c.lab, n: c.n });
  }
  const minWeight = options.minWeight ?? 0.02;
  return kept
    .map((c) => ({ color: labToHex(c.lab), weight: round(c.n / points.length, 3) }))
    .filter((s) => s.weight >= minWeight)
    .sort((a, b) => b.weight - a.weight);
}

/**
 * Average perceptual distance between two palettes: each swatch's ΔE00 to the
 * nearest swatch of the other palette, weighted by coverage, both ways.
 */
export function paletteDistance(a: Swatch[], b: Swatch[]): number {
  if (a.length === 0 || b.length === 0) return Number.NaN;
  const la = a.map((s) => hexToLab(s.color));
  const lb = b.map((s) => hexToLab(s.color));
  const oneWay = (from: Swatch[], fl: Lab[], tl: Lab[]) => {
    let sum = 0;
    let w = 0;
    from.forEach((s, i) => {
      const weight = Math.max(s.weight, 1e-3);
      sum += weight * Math.min(...tl.map((t) => deltaE2000(fl[i], t)));
      w += weight;
    });
    return sum / w;
  };
  return (oneWay(a, la, lb) + oneWay(b, lb, la)) / 2;
}

/** 0–1 similarity from `paletteDistance`: 0.5 at ΔE00 15, 0.9 at 5, about 0.12 at 40. */
export function paletteSimilarity(a: Swatch[], b: Swatch[]): number | undefined {
  const d = paletteDistance(a, b);
  if (Number.isNaN(d)) return undefined;
  return 1 / (1 + (d / 15) ** 2);
}

/** The palette's weighted mean colour. */
export function averageColor(palette: Swatch[]): string | undefined {
  if (palette.length === 0) return undefined;
  let w = 0;
  const sum: Lab = [0, 0, 0];
  for (const s of palette) {
    const lab = hexToLab(s.color);
    const weight = Math.max(s.weight, 1e-3);
    sum[0] += lab[0] * weight;
    sum[1] += lab[1] * weight;
    sum[2] += lab[2] * weight;
    w += weight;
  }
  return labToHex([sum[0] / w, sum[1] / w, sum[2] / w]);
}

export const round = (v: number, digits = 3) => {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
};
