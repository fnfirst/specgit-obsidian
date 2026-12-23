import { defineConfig } from "eslint/config";

const { default: obsidianmd } = await import(process.env.STORE_RULES);

export default defineConfig([
  { ignores: ["**/*", "!src/", "!src/**"] },
  ...obsidianmd.configs.recommended,
  { languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } } },
  {
    files: ["src/**/*.ts", "src/**/*.tsx"],
    rules: {
      "no-undef": "off",
      "obsidianmd/ui/sentence-case": ["warn", { brands: ["specgit", "GitHub", "Markdown", "Obsidian"], allowAutoFix: false }],
    },
  },
]);
