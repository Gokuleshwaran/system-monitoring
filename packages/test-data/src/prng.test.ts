import { describe, expect, it } from 'vitest';
import { createRng, hashSeed, unitAt } from './prng.js';

describe('createRng', () => {
  it('gives the same sequence for the same seed and a different one for another', () => {
    const a = createRng(42);
    const b = createRng(42);
    const c = createRng(43);
    const first = [a.next(), a.next(), a.next()];
    expect([b.next(), b.next(), b.next()]).toEqual(first);
    expect([c.next(), c.next(), c.next()]).not.toEqual(first);
  });
  it('stays inside its ranges', () => {
    const rng = createRng(1);
    for (let i = 0; i < 1000; i += 1) {
      const n = rng.next();
      expect(n).toBeGreaterThanOrEqual(0);
      expect(n).toBeLessThan(1);
      const k = rng.int(3, 5);
      expect([3, 4, 5]).toContain(k);
      const f = rng.between(10, 20);
      expect(f).toBeGreaterThanOrEqual(10);
      expect(f).toBeLessThan(20);
    }
  });
  it('picks from a list, refuses an empty one, and chance obeys its extremes', () => {
    const rng = createRng(9);
    expect(['a', 'b']).toContain(rng.pick(['a', 'b']));
    expect(() => rng.pick([])).toThrow(RangeError);
    expect(rng.chance(0)).toBe(false);
    expect(rng.chance(1)).toBe(true);
  });
});

describe('hashSeed and unitAt', () => {
  it('hashes parts reproducibly and tells ("ab","c") from ("a","bc")', () => {
    expect(hashSeed('x', 1)).toBe(hashSeed('x', 1));
    expect(hashSeed('ab', 'c')).not.toBe(hashSeed('a', 'bc'));
  });
  it('unitAt depends only on seed and key', () => {
    expect(unitAt(5, 1000)).toBe(unitAt(5, 1000));
    expect(unitAt(5, 1000)).not.toBe(unitAt(5, 1002));
    expect(unitAt(5, 1000)).toBeGreaterThanOrEqual(0);
    expect(unitAt(5, 1000)).toBeLessThan(1);
  });
});
