// @ts-check

import { defineConfig } from "eslint/config";
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier";
import unicorn from "eslint-plugin-unicorn";
import importPlugin from "eslint-plugin-import-x";

export default defineConfig([
  {
    ignores: [
      "node_modules",
      "dist",
      // Swamp-era deno code is out of scope for the node project.
      "extensions/**",
      "packages/**",
      "workflows/**",
      "docker/**",
      "vaults/**",
      ".swamp/**",
      "models/**",
    ],
  },

  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    plugins: {
      unicorn,
      "import-x": importPlugin,
    },
  },
  {
    // Styling rules
    rules: {
      "spaced-comment": ["error", "always", { markers: ["/"] }],
      curly: "error",
      "@typescript-eslint/array-type": ["error", { default: "array-simple" }],
      "@typescript-eslint/consistent-type-definitions": "error",
      "unicorn/catch-error-name": "error",
      "import-x/order": ["error"],
    },
  },
  {
    // Relax strict rules
    rules: {
      "@typescript-eslint/no-explicit-any": ["off"],
    },
  },
  {
    rules: {
      // Strict rules
      eqeqeq: ["error", "smart"],
      "no-duplicate-imports": "error",
      // Ref: https://github.com/typescript-eslint/typescript-eslint/issues/3797
      "valid-typeof": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_.+", ignoreRestSiblings: true },
      ],
      "@typescript-eslint/explicit-member-accessibility": "error",
      "@typescript-eslint/prefer-ts-expect-error": "error",
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-import-type-side-effects": "error",
      "unicorn/no-useless-spread": "error",
      "unicorn/no-array-reduce": "error",
      "unicorn/no-for-each": "error",
    },
  },
  prettier,
]);
