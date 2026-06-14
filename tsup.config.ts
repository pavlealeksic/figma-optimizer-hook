import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    hook: "src/hook.ts",
  },
  format: ["esm"],
  target: "node20",
  platform: "node",
  outDir: "dist",
  clean: true,
  sourcemap: false,
  dts: false,
  shims: true,
  // The CLI must be directly executable as an MCP stdio server.
  banner: {
    js: "#!/usr/bin/env node",
  },
});
