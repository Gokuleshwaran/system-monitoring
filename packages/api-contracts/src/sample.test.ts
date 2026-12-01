import { describe, expect, it } from 'vitest';
import * as entry from './index.js';

describe('sample', () => {
  it('loads the package entry point', () => {
    expect(entry).toBeDefined();
  });
});
