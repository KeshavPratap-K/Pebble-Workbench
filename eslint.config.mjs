// ESLint (flat config) for the TypeScript in packages/*/src and the scripts in release/ (npm run lint:ts).
// Type-aware rules are limited to the ones that find real bugs (no-unnecessary-type-assertion is left out: it
// removes casts that keep literal types from widening); the "no-unsafe-*" family is left out
// because it only restates every `any` that JSON.parse and the Theia typings produce.
import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

const sources = ['packages/*/src/**/*.{ts,tsx}'];

export default tseslint.config(
    { ignores: ['**/lib/**', '**/node_modules/**', '**/.browser_modules/**', 'dist/**', 'packages/*/src/live/**'] },
    {
        files: [...sources, 'release/*.mjs'],
        extends: [js.configs.recommended],
        rules: {
            eqeqeq: ['error', 'always'],
            'preserve-caught-error': 'off',     // errors are rewritten for the user on purpose; a cause could carry full addresses
        },
    },
    {
        files: ['release/*.mjs'],
        languageOptions: { globals: globals.node },
    },
    {
        files: sources,
        extends: [tseslint.configs.recommended],
        languageOptions: {
            parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
        },
        rules: {
            '@typescript-eslint/no-floating-promises': ['error', {
                // node:test's test() and describe() return promises that the runner collects.
                allowForKnownSafeCalls: [{ from: 'package', package: 'node:test', name: ['test', 'it', 'describe', 'suite'] }],
            }],
            // Callbacks that return a promise are how work is started from event handlers, timers and forEach here.
            '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: false }],
            '@typescript-eslint/await-thenable': 'error',
            '@typescript-eslint/no-namespace': 'off', // Theia's idiom for a feature's command ids
            '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' }],
        },
    },
    {
        // Registry and VS Code manifest JSON is not typed here.
        files: ['packages/pebble-core/src/{extension-sources,vsix}{,.test}.ts'],
        rules: { '@typescript-eslint/no-explicit-any': 'off' },
    },
    {
        // Theia's own idioms: webpack-resolved JSON through require() and CommonJS `export =` modules.
        files: ['packages/pebble-theia/src/browser/{pebble-themes.ts,pebble-extensions-views.tsx}'],
        rules: { '@typescript-eslint/no-require-imports': 'off' },
    },
    {
        files: ['packages/*/src/**/*.tsx'],
        plugins: { 'react-hooks': reactHooks },
        rules: {
            'react-hooks/rules-of-hooks': 'error',
            'react-hooks/exhaustive-deps': 'warn',
        },
    },
);
