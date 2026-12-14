/**
 * Zoom and pan math for the vault image viewer.
 *
 * The image is drawn at its fitted size and transformed with
 * `translate(x, y) scale(scale)` around its center. Points are in screen
 * pixels relative to the fitted image's center. Panning is limited so the
 * zoomed image always covers the fitted box (no empty gutters).
 *
 * @module renderer/components/VaultMedia/image-zoom
 */

export interface Zoom { scale: number; x: number; y: number }
export interface Box { width: number; height: number }

export const MIN_SCALE = 1;
export const MAX_SCALE = 8;
export const FIT: Zoom = Object.freeze({ scale: 1, x: 0, y: 0 });

/** Keep the offset inside the range where the image still covers the box. */
export function clampPan(z: Zoom, box: Box): Zoom {
  if (z.scale <= MIN_SCALE) return { ...FIT };
  const maxX = (box.width * (z.scale - 1)) / 2;
  const maxY = (box.height * (z.scale - 1)) / 2;
  const clamp = (v: number, m: number) => Math.min(m, Math.max(-m, v)) + 0; // + 0 turns -0 into 0
  return { scale: z.scale, x: clamp(z.x, maxX), y: clamp(z.y, maxY) };
}

/** Multiply the scale by `factor`, keeping the image point under `at` fixed. */
export function zoomAt(z: Zoom, factor: number, at: { x: number; y: number }, box: Box): Zoom {
  const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, z.scale * factor));
  if (scale === MIN_SCALE) return { ...FIT };
  const k = scale / z.scale;
  return clampPan({ scale, x: at.x - (at.x - z.x) * k, y: at.y - (at.y - z.y) * k }, box);
}

/** Move a zoomed image by a pointer drag of (dx, dy). */
export function panBy(z: Zoom, dx: number, dy: number, box: Box): Zoom {
  return clampPan({ scale: z.scale, x: z.x + dx, y: z.y + dy }, box);
}
