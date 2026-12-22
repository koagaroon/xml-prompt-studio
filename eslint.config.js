// ESLint flat config (ESLint 9+). Matches Vite's React+TypeScript template
// recommendations: typescript-eslint base + react-hooks + react-refresh.
import { defineConfig } from "eslint/config";
import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import tseslint from "typescript-eslint";

export default defineConfig(
  // Generated outputs and external sources we don't lint.
  {
    ignores: ["dist", "src-tauri/target", "src-tauri/gen", "node_modules"],
  },
  {
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    files: ["src/**/*.{ts,tsx}"],
    languageOptions: {
      ecmaVersion: "latest",
      globals: globals.browser,
    },
    plugins: {
      // The plugin's nested preset catalog isn't an ESLint config. Register only its rules and metadata.
      "react-hooks": { meta: reactHooks.meta, rules: reactHooks.rules },
      "react-refresh": reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      "react-refresh/only-export-components": ["warn", { allowConstantExport: true }],
    },
  },
  {
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    files: ["vite.config.ts"],
    languageOptions: {
      ecmaVersion: "latest",
      globals: globals.node,
    },
  },
  // Node-run config and maintenance scripts.
  {
    extends: [js.configs.recommended],
    files: ["eslint.config.js", "scripts/**/*.{mjs,js}"],
    languageOptions: {
      ecmaVersion: "latest",
      globals: globals.node,
    },
  },
  // public/ scripts execute in the webview EXACTLY as written — no
  // bundler, no transpilation — so their syntax floor is whatever the
  // oldest supported webview parses. Enforce the declared ES2019 floor
  // at lint time: a newer construct (the lookbehind-regex class) would
  // otherwise pass lint and fail only at parse time on old engines.
  {
    extends: [js.configs.recommended],
    files: ["public/**/*.js"],
    languageOptions: {
      ecmaVersion: 2019,
      globals: globals.browser,
    },
  }
);
