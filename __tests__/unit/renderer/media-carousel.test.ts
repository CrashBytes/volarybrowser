import { describe, it, expect } from 'vitest';
import { carouselOrder, stepIndex } from '../../../src/renderer/components/VaultMedia/media-carousel';

describe('stepIndex', () => {
  it('moves forward and back by one', () => {
    expect(stepIndex(5, 2, 1)).toBe(3);
    expect(stepIndex(5, 2, -1)).toBe(1);
  });

  it('wraps past the last item to the first, and before the first to the last', () => {
    expect(stepIndex(5, 4, 1)).toBe(0);
    expect(stepIndex(5, 0, -1)).toBe(4);
  });

  it('stays put with a single item', () => {
    expect(stepIndex(1, 0, 1)).toBe(0);
    expect(stepIndex(1, 0, -1)).toBe(0);
  });

  it('returns -1 for an empty list or an index not in the list', () => {
    expect(stepIndex(0, 0, 1)).toBe(-1);
    expect(stepIndex(3, -1, 1)).toBe(-1);
    expect(stepIndex(3, 3, 1)).toBe(-1);
  });
});

describe('carouselOrder', () => {
  const item = (id: string, name: string, savedAt: number) => ({ id, name, savedAt });

  it('follows the on-screen order: groups first, then the rest', () => {
    const a1 = item('a1', 'beach-1.jpg', 1);
    const x = item('x', 'a1b2c3d4e5.jpg', 2);
    const a2 = item('a2', 'beach-2.jpg', 3);
    const groups = [{ key: 'beach', label: 'beach', items: [a1, a2] }];
    expect(carouselOrder(groups, [x]).map((i) => i.id)).toEqual(['a1', 'a2', 'x']);
  });

  it('is just the ungrouped list when there are no groups', () => {
    const list = [item('a', 'a.jpg', 1), item('b', 'b.jpg', 2)];
    expect(carouselOrder([], list).map((i) => i.id)).toEqual(['a', 'b']);
  });
});
