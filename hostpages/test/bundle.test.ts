/** 打包产物冒烟测试：启动 dist/server.mjs（npm test 会先构建），经 OAuth 登录后上传 rar 与 zip 压缩包。 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { makeRar, makeZip } from "./archives.ts";

const DIST = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist");
const PORT = 18900 + Math.floor(Math.random() * 90);
const ORIGIN = `http://localhost:${PORT}`;
let server: ChildProcess;
let mes: http.Server;
let data: string;
const cookies = new Map<string, string>();

async function call(target: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (cookies.size) headers.set("Cookie", [...cookies].map(([key, value]) => `${key}=${value}`).join("; "));
  const response = await fetch(new URL(target, ORIGIN), { ...init, headers, redirect: "manual" });
  for (const line of response.headers.getSetCookie()) {
    const [pair] = line.split(";");
    const index = pair!.indexOf("=");
    cookies.set(pair!.slice(0, index), pair!.slice(index + 1));
  }
  return response;
}

before(async () => {
  data = fs.mkdtempSync(path.join(os.tmpdir(), "hostpages-bundle-"));
  mes = http.createServer((request, response) => {
    const ok = request.headers.authorization === "Bearer bundle-test-token-0001";
    response.writeHead(ok ? 200 : 401, { "Content-Type": "application/json" });
    response.end(JSON.stringify(ok ? { id: 7, role: "admin", name: "Bundle", employeeNo: "B7" } : {}));
  });
  await new Promise<void>((resolve) => mes.listen(0, "127.0.0.1", resolve));
  const mesPort = (mes.address() as { port: number }).port;
  server = spawn(process.execPath, [path.join(DIST, "server.mjs")], {
    env: { ...process.env, HOSTPAGES_DATA: data, PORT: String(PORT), HOSTPAGES_ORIGIN: ORIGIN,
      HOSTPAGES_MES_ME_URL: `http://127.0.0.1:${mesPort}/me` },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      if ((await fetch(ORIGIN + "/link/_health")).ok) return;
    } catch {
      // 服务尚未就绪。
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("bundled server did not start");
});

after(() => {
  server?.kill();
  mes?.close();
  fs.rmSync(data, { recursive: true, force: true });
});

test("bundled server: OAuth login, rar and zip site upload", async () => {
  const authorize = (await call("/link/_api/oauth/start")).headers.get("location")!;
  assert.equal((await call(authorize)).status, 200);
  let csrf = (await (await call("/link/_api/session")).json() as { csrf: string }).csrf;
  const granted = await call(authorize, { method: "POST", headers: { Authorization: "Bearer bundle-test-token-0001", "X-CSRF-Token": csrf } });
  const callback = (await granted.json() as { redirect: string }).redirect;
  assert.equal((await call(callback)).headers.get("location"), "/link/");
  csrf = (await (await call("/link/_api/session")).json() as { csrf: string }).csrf;

  for (const [name, archive, slug] of [
    ["site.rar", makeRar([{ name: "dist/index.html", data: "<h1>bundled rar</h1>" }]), "bundle-rar"],
    ["site.zip", makeZip([{ name: "index.html", data: "<h1>bundled zip</h1>", deflate: true }]), "bundle-zip"],
  ] as const) {
    const body = new FormData();
    body.append("name", name);
    body.append("slug", slug);
    body.append("mode", "archive");
    body.append("files", new Blob([new Uint8Array(archive)]), name);
    const result = await call("/link/_api/sites", { method: "POST", body, headers: { "X-CSRF-Token": csrf } });
    assert.equal(result.status, 201, await result.text());
    assert.match(await (await fetch(`${ORIGIN}/link/${slug}/`)).text(), /bundled/);
  }
});
