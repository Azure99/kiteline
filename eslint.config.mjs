import js from "@eslint/js";
import stylistic from "@stylistic/eslint-plugin";
import globals from "globals";
import tseslint from "typescript-eslint";
import hooks from "eslint-plugin-react-hooks";

const nodeOnlyShared = [
  "node/*",
  "node/cli/*",
  "windows/*",
  "protocol/stdio",
  "protocol/ws",
  "protocol/file-stream",
  "protocol/http-stream",
  "terminal/node",
  "terminal/windows",
  "terminal/pane",
];

export default tseslint.config(
  { ignores: ["**/dist/**", "**/node_modules/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    rules: { "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }] },
  },
  {
    plugins: { "@stylistic": stylistic },
    rules: {
      curly: ["error", "all"],
      "one-var": ["error", "never"],
      "@stylistic/max-statements-per-line": ["error", { max: 1 }],
      "@stylistic/lines-between-class-members": [
        "error",
        "always",
        { exceptAfterSingleLine: true },
      ],
      "@stylistic/padding-line-between-statements": [
        "error",
        {
          blankLine: "always",
          prev: "*",
          next: ["function", "class", "interface", "type", "export"],
        },
        { blankLine: "always", prev: ["function", "class", "interface", "type"], next: "*" },
        { blankLine: "any", prev: "export", next: "export" },
        { blankLine: "always", prev: "import", next: "*" },
        { blankLine: "any", prev: "import", next: "import" },
        { blankLine: "always", prev: "*", next: "return" },
        { blankLine: "always", prev: ["const", "let"], next: "*" },
        { blankLine: "any", prev: ["const", "let"], next: ["const", "let"] },
        { blankLine: "always", prev: "block-like", next: "*" },
        {
          blankLine: "always",
          prev: "*",
          next: ["multiline-expression", "multiline-const", "multiline-let"],
        },
        {
          blankLine: "always",
          prev: ["multiline-expression", "multiline-const", "multiline-let"],
          next: "*",
        },
      ],
      "no-nested-ternary": "error",
      complexity: ["warn", 20],
      "max-depth": ["warn", 4],
      "max-lines-per-function": ["warn", { max: 80, skipBlankLines: true, skipComments: true }],
    },
  },
  {
    files: ["packages/*/test/**"],
    rules: { "max-lines-per-function": "off" },
  },
  {
    files: ["packages/web/**/*.{ts,tsx}"],
    plugins: { "react-hooks": hooks },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "warn",
    },
  },
  {
    files: ["packages/web/src/**/*.{ts,tsx}", "packages/shared/src/**/*.ts"],
    ignores: nodeOnlyShared.map((path) => `packages/shared/src/${path}.ts`),
    rules: {
      "no-restricted-properties": [
        "error",
        ...[
          ["Promise", "withResolvers"],
          ["AbortSignal", "any"],
        ].map(([object, property]) => ({
          object,
          property,
          message: "Not available in the supported Chromium 111 runtime.",
        })),
      ],
    },
  },
  {
    files: ["packages/web/src/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: nodeOnlyShared.map((path) => `@kiteline/shared/${path}`),
              message: "The browser cannot use Node-only shared entry points.",
            },
          ],
        },
      ],
    },
  },
);
