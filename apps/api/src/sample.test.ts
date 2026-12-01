import { describe, expect, it } from 'vitest';
import * as entry from './config/env.js';

describe('sample', () => {
  it('loads the package config module', () => {
    expect(entry).toBeDefined();
  });
});
