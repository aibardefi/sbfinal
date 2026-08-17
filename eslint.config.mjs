import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Standalone Node/Playwright harnesses for the mockups — not app code,
    // and they legitimately use require().
    "mockups/**",
    // A second Next app living here until it gets its own repo. It lints
    // itself, with its own config and its own dependencies.
    "pump-site/**",
  ]),
]);

export default eslintConfig;
