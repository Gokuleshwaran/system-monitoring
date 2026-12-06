import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { renderReference } from './api-reference-lib.mjs';

const surface = {
  api_base_path: '/api/v1',
  contracts: [
    {
      id: 'H1',
      method: 'GET',
      path: '/api/v1/health',
      auth: 'none',
      roles: [],
      response: { status: { type: 'const:"ok"', required: true } },
    },
    {
      id: 'M1',
      method: 'POST',
      path: '/api/v1/admin/enrollment-tokens',
      auth: 'dashboard',
      roles: ['admin'],
      request: {
        bound_cidr: { type: 'string', required: true },
        label: { type: 'string|null', required: false },
      },
      response: { token: { type: 'string', required: true } },
    },
  ],
};
const errors = {
  rate_limited: {
    status: 429,
    retryable: true,
    title: 'Too many requests',
    detail: 'Slow down | later',
  },
};

describe('renderReference', () => {
  const text = renderReference(surface, errors);
  it('groups endpoints, shows roles, fields and optionality', () => {
    assert.match(text, /## Health/);
    assert.match(text, /## Administration/);
    assert.match(
      text,
      /\| M1 \| `POST \/api\/v1\/admin\/enrollment-tokens` \| dashboard \| admin \|/,
    );
    assert.match(text, /`bound_cidr`: string/);
    assert.match(text, /`label`: string or null \(optional\)/);
    assert.match(text, /\| H1 \|.*\| any \|/);
  });
  it('lists the error catalog without breaking the table', () => {
    assert.match(
      text,
      /\| `rate_limited` \| 429 \| yes \| Too many requests \| Slow down \/ later \|/,
    );
  });
  it('is deterministic', () => {
    assert.equal(renderReference(surface, errors), text);
  });
});
