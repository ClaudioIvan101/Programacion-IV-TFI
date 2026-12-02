export default [{
  files: ['**/*.js', '**/*.mjs'],
  ignores: ['node_modules/**'],
  languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
  rules: { 'no-debugger': 'error', 'no-duplicate-case': 'error', 'no-unreachable': 'error' },
}];
