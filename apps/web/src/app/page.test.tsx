// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import HomePage from './page';

afterEach(cleanup);

describe('home page', () => {
  it('renders the heading inside the main landmark that the skip link targets', () => {
    render(<HomePage />);
    const main = screen.getByRole('main');
    expect(main.id).toBe('main');
    expect(
      screen.getByRole('heading', { name: 'System Monitoring Dashboard' }),
    ).toBeTruthy();
  });
});
