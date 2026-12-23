import { defineConfig } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

export default defineConfig([
  { ignores: ["main.js", "node_modules/**", "coverage/**", "esbuild.config.mjs", "eslint.store.config.mjs", "lint-store.mjs", "vitest.config.ts", "vitest.gc.config.ts", "scripts/vendor-shared.mjs", "scripts/public-mirror.mjs"] },
  ...obsidianmd.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        projectService: { allowDefaultProject: ["eslint.config.*"] },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "obsidianmd/ui/sentence-case": ["warn", { brands: ["specgit", "GitHub", "Markdown", "Obsidian"], allowAutoFix: false }],
    },
  },
  {
    files: ["src/**/*.ts", "src/**/*.tsx"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "AssignmentExpression[left.type='MemberExpression'][left.object.type='MemberExpression'][left.object.property.name='style'][right.type='Literal']",
          message: "Avoid static inline style assignments; use CSS classes or el.style.removeProperty(...) instead.",
        },
        {
          selector: "AssignmentExpression[left.type='MemberExpression'][left.object.type='MemberExpression'][left.object.property.name='style'][right.type='TemplateLiteral'][right.expressions.length=0]",
          message: "Avoid static inline style assignments; use CSS classes or el.style.removeProperty(...) instead.",
        },
        {
          selector: "CallExpression[callee.type='MemberExpression'][callee.property.name='setAttribute'][arguments.0.value='style'][arguments.1.type='Literal']",
          message: "Avoid static setAttribute('style', ...); use CSS classes or setCssProps(...) instead.",
        },
        {
          selector: "CallExpression[callee.type='MemberExpression'][callee.property.name='setAttribute'][arguments.0.value='style'][arguments.1.type='TemplateLiteral'][arguments.1.expressions.length=0]",
          message: "Avoid static setAttribute('style', ...); use CSS classes or setCssProps(...) instead.",
        },
      ],
    },
  },
  {
    files: ["test/**/*.ts", "test/**/*.tsx"],
    rules: {
      "obsidianmd/prefer-create-el": "off",
      "obsidianmd/no-global-this": "off",
      "obsidianmd/no-nodejs-modules": "off",
      "obsidianmd/prefer-window-timers": "off",
      "@typescript-eslint/no-deprecated": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/unbound-method": "off",
    },
  },
  {
    files: ["test/stylesheet.ts"],
    rules: { "obsidianmd/no-forbidden-elements": "off" },
  },
]);
