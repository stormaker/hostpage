// 构建：服务端打包为单文件 dist/server.mjs（含全部依赖），前端 TS 编译到 dist/static。
import { build } from "esbuild";
import fs from "node:fs";

fs.rmSync("dist", { recursive: true, force: true });
fs.mkdirSync("dist/static", { recursive: true });
for (const name of fs.readdirSync("static")) fs.copyFileSync(`static/${name}`, `dist/static/${name}`);

await build({
  entryPoints: ["src/server/main.ts"],
  outfile: "dist/server.mjs",
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  external: ["pg-native"],
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  legalComments: "none",
});

await build({
  entryPoints: ["src/client/app.ts", "src/client/oauth.ts", "src/client/share.ts", "src/client/siteLock.ts"],
  outdir: "dist/static",
  bundle: true,
  platform: "browser",
  target: ["es2022"],
  format: "iife",
  minify: false,
  entryNames: "[name]",
});
fs.renameSync("dist/static/siteLock.js", "dist/static/site-lock.js");
console.log("built dist/server.mjs and dist/static");
