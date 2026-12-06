// @vitest-environment jsdom
import { mockMachineList } from '@smd/api-contracts';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiClientProvider } from '../../lib/api';
import type { ApiClient } from '../../lib/api';
import HomePage from './page';

afterEach(cleanup);

describe('home page', () => {
  it('is the machine inventory', async () => {
    const client = {
      request: async () => mockMachineList,
    } as unknown as ApiClient;
    render(
      <ApiClientProvider baseUrl="https://api.example.com" client={client}>
        <HomePage />
      </ApiClientProvider>,
    );
    expect(screen.getByRole('heading', { name: 'Machines' })).toBeTruthy();
    expect(
      await screen.findByRole('link', { name: '192.0.2.10' }),
    ).toBeTruthy();
  });
});
