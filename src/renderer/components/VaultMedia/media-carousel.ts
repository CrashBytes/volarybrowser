/**
 * Carousel ordering for the vault viewer.
 *
 * The viewer steps through items in the same order the gallery shows them:
 * name groups first, then everything else, wrapping at both ends.
 *
 * @module renderer/components/VaultMedia/media-carousel
 */

import type { NameGroup } from './media-groups';

/** Items in on-screen order: each group's items, then the ungrouped ones. */
export function carouselOrder<T>(groups: NameGroup<T>[], ungrouped: T[]): T[] {
  return [...groups.flatMap((g) => g.items), ...ungrouped];
}

/**
 * Index `delta` steps from `index` in a list of `length`, wrapping around.
 * Returns -1 when the list is empty or `index` is not in it.
 */
export function stepIndex(length: number, index: number, delta: number): number {
  if (length <= 0 || index < 0 || index >= length) return -1;
  return (((index + delta) % length) + length) % length;
}
