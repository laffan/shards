import { describe, expect, it } from 'vitest';
import { deltaE2000, hexToLab, labToHex, normalizeHex, rgbToLab } from '../src/color';
import { averageColor, extractPalette, paletteSimilarity } from '../src/palette';

describe('CIEDE2000', () => {
  // Pairs from Sharma, Wu & Dalal (2005); expected values computed with colour-science 0.4.
  const pairs: [number[], number[], number][] = [
    [[50, 2.6772, -79.7751], [50, 0, -82.7485], 2.0425],
    [[50, 3.1571, -77.2803], [50, 0, -82.7485], 2.8615],
    [[50, 0, 0], [50, -1, 2], 2.3669],
    [[50, 2.5, 0], [73, 25, -18], 27.1492],
    [[60.2574, -34.0099, 36.2677], [60.4626, -34.1751, 39.4387], 1.2644],
    [[22.7233, 20.0904, -46.694], [23.0331, 14.973, -42.5619], 2.0373],
    [[50, 2.49, -0.001], [50, -2.49, 0.0009], 7.1792],
  ];
  it.each(pairs)('%j vs %j = %d', (a, b, expected) => {
    expect(deltaE2000(a as [number, number, number], b as [number, number, number])).toBeCloseTo(expected, 3);
    expect(deltaE2000(b as [number, number, number], a as [number, number, number])).toBeCloseTo(expected, 3);
  });

  it('converts sRGB to Lab like colour-science', () => {
    const [L, a, b] = rgbToLab([255, 128, 0]);
    expect(L).toBeCloseTo(67.05, 1);
    expect(a).toBeCloseTo(42.83, 1);
    expect(b).toBeCloseTo(74.03, 1);
  });

  it('round-trips hex through Lab', () => {
    for (const hex of ['#000000', '#ffffff', '#ff8000', '#2a5aa8', '#7a0a0a']) expect(labToHex(hexToLab(hex))).toBe(hex);
  });

  it('normalises hex', () => {
    expect(normalizeHex('#ABC')).toBe('#aabbcc');
    expect(normalizeHex('FF0000')).toBe('#ff0000');
    expect(normalizeHex('red')).toBeNull();
  });
});

function blocks(colors: [number, number, number][], widths: number[], height = 20) {
  const width = widths.reduce((a, b) => a + b, 0);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    let x = 0;
    colors.forEach((c, k) => {
      for (let i = 0; i < widths[k]; i++, x++) {
        const o = (y * width + x) * 4;
        data.set([...c, 255], o);
      }
    });
  }
  return { data, width, height };
}

describe('palette', () => {
  it('finds the blocks of a synthetic image, weighted by area', () => {
    const img = blocks(
      [
        [200, 40, 30],
        [30, 60, 160],
        [240, 230, 200],
      ],
      [60, 30, 10],
    );
    const p = extractPalette(img, { count: 5 });
    expect(p.length).toBe(3);
    expect(deltaE2000(hexToLab(p[0].color), rgbToLab([200, 40, 30]))).toBeLessThan(1);
    expect(p[0].weight).toBeCloseTo(0.6, 1);
    expect(p[1].weight).toBeCloseTo(0.3, 1);
    expect(p[2].weight).toBeCloseTo(0.1, 1);
  });

  it('is deterministic and skips transparent pixels', () => {
    const img = blocks(
      [
        [10, 10, 10],
        [250, 250, 250],
      ],
      [50, 50],
    );
    for (let i = 3; i < img.data.length; i += 8) img.data[i] = 0; // half the pixels transparent
    expect(extractPalette(img)).toEqual(extractPalette(img));
    const all = blocks([[10, 200, 10]], [10]);
    all.data.fill(0);
    expect(extractPalette(all)).toEqual([]);
  });

  it('scores similar palettes above different ones', () => {
    const warm = [{ color: '#c0392b', weight: 0.6 }, { color: '#f0a020', weight: 0.4 }];
    const warm2 = [{ color: '#b8402a', weight: 0.5 }, { color: '#e8a830', weight: 0.5 }];
    const cold = [{ color: '#1f47a8', weight: 0.7 }, { color: '#8ec5ea', weight: 0.3 }];
    expect(paletteSimilarity(warm, warm)).toBeCloseTo(1, 6);
    expect(paletteSimilarity(warm, warm2)!).toBeGreaterThan(0.8);
    expect(paletteSimilarity(warm, cold)!).toBeLessThan(0.2);
    expect(paletteSimilarity(warm, [])).toBeUndefined();
    expect(averageColor(warm)).toMatch(/^#[0-9a-f]{6}$/);
  });
});
