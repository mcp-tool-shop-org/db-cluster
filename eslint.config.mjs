import tseslint from 'typescript-eslint';

export default tseslint.config(
    {
        ignores: ['dist/**', 'node_modules/**', 'coverage/**', 'site/**', 'dashboard/**', 'examples/**', 'test/**', 'scripts/**'],
    },
    {
        files: ['src/**/*.ts'],
        languageOptions: {
            parser: tseslint.parser,
            parserOptions: {
                ecmaVersion: 'latest',
                sourceType: 'module',
            },
        },
        plugins: {
            '@typescript-eslint': tseslint.plugin,
        },
        linterOptions: {
            reportUnusedDisableDirectives: 'error',
        },
        rules: {
            '@typescript-eslint/no-explicit-any': 'error',
            '@typescript-eslint/no-require-imports': 'error',
            '@typescript-eslint/no-unused-vars': [
                'error',
                {
                    argsIgnorePattern: '^_',
                    varsIgnorePattern: '^_',
                    caughtErrorsIgnorePattern: '^_',
                },
            ],
            'no-restricted-syntax': [
                'error',
                {
                    selector: "TSAsExpression > CallExpression[callee.property.name='get']",
                    message: 'Do not cast SQLite .get() results with `as`; use typed statement generics and runtime row validation.',
                },
                {
                    selector: "TSAsExpression > CallExpression[callee.property.name='all']",
                    message: 'Do not cast SQLite .all() results with `as`; use typed statement generics and runtime row validation.',
                },
            ],
        },
    },
);
