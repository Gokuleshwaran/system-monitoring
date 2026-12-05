// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import HomePage from './page';

afterEach(cleanup);

describe('home page', () => {
  it('renders its heading', () => {
    render(<HomePage />);
    expect(
      screen.getByRole('heading', { name: 'System Monitoring Dashboard' }),
    ).toBeTruthy();
  });
});
