import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["packages/client/src/index.ts"],
  tsconfig: "tsconfig.bundle.json",
  format: ["esm"],
  dts: true,
  sourcemap: true,
  clean: true,
  target: "node22",
  splitting: false,
  external: ["better-sqlite3", "imapflow", "mailparser", "nodemailer", "zod"],
  outDir: "dist",
});
