import parser from '@typescript-eslint/parser'
import typescript from '@typescript-eslint/eslint-plugin'
import hooks from 'eslint-plugin-react-hooks'

export default [
  { ignores: ['node_modules/**', 'out/**', 'release/**', 'planning/**', 'torrent-data/**', '.local/**', '.claude/**'] },
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: { parser, parserOptions: { ecmaVersion: 'latest', sourceType: 'module', ecmaFeatures: { jsx: true } } },
    plugins: { '@typescript-eslint': typescript },
    rules: { ...typescript.configs.recommended.rules }
  },
  { files: ['src/renderer/**/*.{ts,tsx}'], plugins: { 'react-hooks': hooks }, rules: { ...hooks.configs.recommended.rules } }
]
