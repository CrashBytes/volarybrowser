import { describe, it, expect } from 'vitest';
import {
  FIT, MIN_SCALE, MAX_SCALE, zoomAt, panBy, clampPan,
} from '../../../src/renderer/components/VaultMedia/image-zoom';

const box = { width: 400, height: 300 };

describe('zoomAt', () => {
  it('zooming at the center scales without moving the image', () => {
    const z = zoomAt(FIT, 2, { x: 0, y: 0 }, box);
    expect(z).toEqual({ scale: 2, x: 0, y: 0 });
  });

  it('keeps the point under the pointer fixed', () => {
    // Pointer 100px right of center: that image point sits at 100 * 2 after zoom,
    // so the image shifts left by 100 to keep it under the pointer.
    const z = zoomAt(FIT, 2, { x: 100, y: 0 }, box);
    expect(z.scale).toBe(2);
    expect(z.x).toBe(-100);
    expect(z.y).toBe(0);
  });

  it('never goes below fit or above the maximum', () => {
    expect(zoomAt(FIT, 0.5, { x: 0, y: 0 }, box)).toEqual(FIT);
    const big = zoomAt({ scale: 6, x: 0, y: 0 }, 4, { x: 0, y: 0 }, box);
    expect(big.scale).toBe(MAX_SCALE);
    expect(MIN_SCALE).toBe(1);
  });

  it('returns to centered when zoomed back out to fit', () => {
    const z = zoomAt({ scale: 2, x: -100, y: 50 }, 0.25, { x: 30, y: 30 }, box);
    expect(z).toEqual(FIT);
  });
});

describe('panBy / clampPan', () => {
  it('does not pan at fit', () => {
    expect(panBy(FIT, 50, 50, box)).toEqual(FIT);
  });

  it('pans when zoomed, stopping at the image edges', () => {
    const z = { scale: 2, x: 0, y: 0 };
    expect(panBy(z, 50, -20, box)).toEqual({ scale: 2, x: 50, y: -20 });
    // At 2x a 400x300 box can move at most 200 / 150 each way.
    expect(panBy(z, 1000, -1000, box)).toEqual({ scale: 2, x: 200, y: -150 });
  });

  it('clampPan pulls an out-of-range offset back inside', () => {
    expect(clampPan({ scale: 1.5, x: 500, y: -500 }, box)).toEqual({ scale: 1.5, x: 100, y: -75 });
  });
});
