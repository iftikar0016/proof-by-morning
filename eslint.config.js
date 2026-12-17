import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/", "coverage/", "node_modules/", ".pbm/", "test/fixtures/"] },
  eslint.configs.recommended,
  {
    files: ["**/*.ts"],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    files: ["**/*.{js,mjs}"],
    extends: [tseslint.configs.disableTypeChecked],
    // Plain Node scripts (bin/pbm-guard.mjs): the few globals they use.
    languageOptions: {
      globals: { process: "readonly", console: "readonly", setTimeout: "readonly", setInterval: "readonly" },
    },
  },
  {
    // The city screen's page runs in the browser.
    files: ["src/city/public/*.js"],
    languageOptions: {
      globals: { document: "readonly", EventSource: "readonly", Date: "readonly", JSON: "readonly", setInterval: "readonly", setTimeout: "readonly", clearTimeout: "readonly", window: "readonly", Element: "readonly" },
    },
  },
);
