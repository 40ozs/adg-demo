import nextVitals from "eslint-config-next/core-web-vitals";
import nextTypescript from "eslint-config-next/typescript";

const config = [
  { ignores: [".next/**", ".edge-assets/**", ".wrangler/**", "node_modules/**", "next-env.d.ts", "scripts/**/*.cjs"] },
  ...nextVitals,
  ...nextTypescript,
  {
    // Only column choices (lib/table/prefs.ts) and the theme are persisted in the browser, never data
    // (design contract §8.2). Anything else that needs browser storage must say so with a disable comment.
    rules: {
      "no-control-regex": "error",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "no-restricted-properties": [
        "error",
        { object: "window", property: "localStorage", message: "No client-side persistence of operational data." },
        { object: "window", property: "sessionStorage", message: "No client-side persistence of operational data." },
      ],
    },
  },
];

export default config;
