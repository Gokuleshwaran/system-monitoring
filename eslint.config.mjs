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
      globals: { process: 'readonly', console: 'readonly' },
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
