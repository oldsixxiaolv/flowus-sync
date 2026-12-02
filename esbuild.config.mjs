import esbuild from "esbuild";

const mode = process.argv[2] ?? "dev";

if (mode === "test") {
  await esbuild.build({
    entryPoints: ["tests/all.test.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    outfile: "tests-dist/all.test.mjs",
    external: ["obsidian", "node:test", "node:assert", "node:assert/strict"],
  });
} else {
  const prod = mode === "production";
  await esbuild.build({
    entryPoints: ["src/main.ts"],
    bundle: true,
    external: ["obsidian"],
    format: "cjs",
    target: "es2022",
    outfile: "main.js",
    sourcemap: prod ? false : "inline",
    minify: prod,
    legalComments: "none",
    logLevel: "info",
  });
}
