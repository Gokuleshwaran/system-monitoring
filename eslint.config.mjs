import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/.next/**',
      '**/node_modules/**',
      '**/coverage/**',
      '**/playwright-report/**',
      '**/test-results/**',
      '**/next-env.d.ts',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.mjs'],
    languageOptions: {
      globals: {
        process: 'readonly',
        console: 'readonly',
        fetch: 'readonly',
        URL: 'readonly',
        AbortSignal: 'readonly',
        Buffer: 'readonly',
      },
    },
  },
  {
    files: ['**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-unused-vars': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
    },
  },
  {
    // Collection is kept apart from transport and queue code (E4-2, AC4).
    files: ['apps/agent/src/collectors/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '**/transport',
                '**/transport/*',
                '**/queue',
                '**/queue/*',
              ],
              message:
                'Collector code must not import transport or queue modules.',
            },
          ],
        },
      ],
    },
  },
  {
    // Browser-safe packages: no Node.js modules, no environment access, no server-only helpers (SMD-24, AC3).
    files: [
      'packages/api-contracts/src/**/*.ts',
      'packages/shared-types/src/**/*.ts',
    ],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['node:*'],
              message: 'Browser-safe package: Node.js modules are not allowed.',
            },
            {
              group: [
                'fs',
                'path',
                'os',
                'child_process',
                'crypto',
                'http',
                'https',
                'net',
                'tls',
                'stream',
                'url',
                'util',
                'zlib',
                'worker_threads',
                'buffer',
                'process',
              ],
              message: 'Browser-safe package: Node.js modules are not allowed.',
            },
            {
              group: ['@smd/validation/env'],
              message:
                'Server-only entry point: never import it from a browser-safe package.',
            },
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        {
          name: 'process',
          message: 'Browser-safe package: do not read the environment.',
        },
        {
          name: 'Buffer',
          message: 'Browser-safe package: Node.js globals are not allowed.',
        },
      ],
    },
  },
  {
    // The Supabase service-role key is only ever read by apps/api.
    files: ['apps/web/**/*.{ts,tsx}', 'apps/agent/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...[
          'Literal[value=/SUPABASE_SERVICE_ROLE_KEY/]',
          'Identifier[name=/SUPABASE_SERVICE_ROLE_KEY/]',
          'TemplateElement[value.raw=/SUPABASE_SERVICE_ROLE_KEY/]',
        ].map((selector) => ({
          selector,
          message:
            'SUPABASE_SERVICE_ROLE_KEY must only be referenced in apps/api.',
        })),
      ],
    },
  },
);
