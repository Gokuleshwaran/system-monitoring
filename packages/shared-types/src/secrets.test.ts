import { describe, expect, it } from 'vitest';
import {
  CREDENTIAL_KEY,
  CREDENTIAL_VALUE,
  REDACTED,
  redactText,
  redactValue,
} from './index.js';

const TOKEN = `smdt_${'A1b2C3d4'.repeat(5).slice(0, 43)}`;
const CREDENTIAL = `smdc_${'Zy9-_x8W'.repeat(6).slice(0, 43)}`;

describe('enrollment token and agent credential prefixes (E6-1)', () => {
  it('are redacted inside free text, error messages and fields', () => {
    expect(redactText(`failed with ${TOKEN} twice ${CREDENTIAL}`)).toBe(
      `failed with ${REDACTED} twice ${REDACTED}`,
    );
    expect(redactValue({ note: CREDENTIAL, nested: [TOKEN] })).toEqual({
      note: REDACTED,
      nested: [REDACTED],
    });
    expect(CREDENTIAL_VALUE.some((shape) => shape.test(TOKEN))).toBe(true);
  });

  it('do not eat ordinary words that start with the letters', () => {
    expect(redactText('smdt is a prefix, smdc_ alone is not a secret')).toBe(
      'smdt is a prefix, smdc_ alone is not a secret',
    );
  });
});

describe('credential-like field names and headers', () => {
  it('redacts values by key at any depth, whatever the case', () => {
    expect(
      redactValue({
        Authorization: 'Bearer abc.def.ghi',
        a: { apiKey: 'x', ok: 1 },
      }),
    ).toEqual({ Authorization: REDACTED, a: { apiKey: REDACTED, ok: 1 } });
    for (const key of [
      'token',
      'x-api-key',
      'client_secret',
      'password',
      'private_key',
    ]) {
      expect(CREDENTIAL_KEY.test(key), key).toBe(true);
    }
  });

  it('reduces errors to name and message, never the stack', () => {
    const redacted = redactValue(new Error(`bad ${CREDENTIAL}`)) as {
      name: string;
      message: string;
    };
    expect(redacted).toEqual({ name: 'Error', message: `bad ${REDACTED}` });
  });

  it('bounds string length and survives circular structures', () => {
    expect((redactText('x'.repeat(5000)) as string).length).toBeLessThan(2100);
    const loop: Record<string, unknown> = {};
    loop['self'] = loop;
    expect(redactValue(loop)).toEqual({ self: '[circular]' });
  });
});
