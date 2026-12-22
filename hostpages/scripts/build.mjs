// 构建：服务端打包为单文件 dist/server.mjs（含全部依赖），前端 TS 编译到 dist/static。
import { build } from "esbuild";
import fs from "node:fs";

fs.rmSync("dist", { recursive: true, force: true });
fs.mkdirSync("dist/static", { recursive: true });
for (const name of fs.readdirSync("static")) fs.copyFileSync(`static/${name}`, `dist/static/${name}`);
// rar 解压所需的 WebAssembly，服务端从 server.mjs 同目录加载。
fs.copyFileSync("node_modules/node-unrar-js/esm/js/unrar.wasm", "dist/unrar.wasm");

// ESM 产物中补齐 CommonJS 依赖会用到的 require、__filename 和 __dirname（node-unrar-js 依赖 __dirname）。
const SERVER_BANNER = {
  js: "import { createRequire as __createRequire } from 'node:module';"
    + " import { fileURLToPath as __fileURLToPath } from 'node:url';"
    + " import { dirname as __pathDirname } from 'node:path';"
    + " const require = __createRequire(import.meta.url);"
    + " const __filename = __fileURLToPath(import.meta.url);"
    + " const __dirname = __pathDirname(__filename);",
};

await build({
  entryPoints: ["src/server/main.ts"],
  outfile: "dist/server.mjs",
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  external: ["pg-native"],
  banner: SERVER_BANNER,
  legalComments: "none",
});

// 只读扫描现有数据的命令行工具（与服务共用扫描规则）。
await build({
  entryPoints: ["src/server/scanCli.ts"],
  outfile: "dist/scan.mjs",
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  external: ["pg-native"],
  banner: SERVER_BANNER,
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
