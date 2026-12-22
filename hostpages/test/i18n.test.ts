/** 接口错误提示的英文版：覆盖所有服务端提示，并按请求头返回。 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXACT, localize } from "../src/server/messages.ts";
import { form, json, setup, type Harness } from "./helpers.ts";

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "server");

test("every fixed server message has an English translation", () => {
  const missing: string[] = [];
  for (const file of fs.readdirSync(SERVER).filter((name) => name.endsWith(".ts"))) {
    const source = fs.readFileSync(path.join(SERVER, file), "utf8");
    for (const match of source.matchAll(/(?:abort|HttpError)\(\d+, "([^"]+)"/g)) {
      if (!Object.hasOwn(EXACT, match[1]!)) missing.push(`${file}: ${match[1]}`);
    }
  }
  assert.deepEqual(missing, []);
});

test("templated server messages are translated", () => {
  const cases: [string, string][] = [
    ["一次最多上传 2000 个文件", "You can upload up to 2000 files at a time."],
    ["不支持的文件名或路径：.env（不能以 . 开头或包含控制字符）", 'Unsupported file name or path: .env (names can\'t start with "." or contain control characters).'],
    ["不支持的静态文件或路径：a.exe", "Unsupported static file or path: a.exe"],
    ["文件内容为可执行程序或脚本，已拒绝：x.txt", "Rejected because the file is an executable or script: x.txt"],
    ["网盘不接收可执行文件或脚本：setup.exe", "Executables and scripts aren't allowed in Drive: setup.exe"],
    ["访问密码需为 4–64 位，且首尾不能有空格", "Passwords must be 4–64 characters with no leading or trailing spaces."],
    ["请输入有效的网站名称（最多 100 字）", "Please enter a valid site name (up to 100 characters)."],
    ["请选择一个文件或一个文件夹（最多 2000 个文件）", "Please choose a file or a folder (up to 2000 files)."],
  ];
  for (const [zh, en] of cases) {
    assert.equal(localize(zh, "en"), en);
    assert.equal(localize(zh, "zh"), zh);
  }
});

let h: Harness;
beforeEach(async () => { h = await setup(); });
afterEach(() => h.cleanup());

test("API errors follow the X-HostPages-Lang header", async () => {
  const english = await h.publisher.change("POST", "drive", {
    headers: { "X-HostPages-Lang": "en" },
    body: form([["name", "x"], ["mode", "file"], ["files", ["hello", "setup.exe"]]]),
  });
  assert.equal(english.status, 422);
  assert.equal((await json(english)).error, "Executables and scripts aren't allowed in Drive: setup.exe");
  const chinese = await h.publisher.change("POST", "drive", {
    body: form([["name", "x"], ["mode", "file"], ["files", ["hello", "setup.exe"]]]),
  });
  assert.equal((await json(chinese)).error, "网盘不接收可执行文件或脚本：setup.exe");
  const anonymous = await h.client().get("/link/_api/sites", { headers: { "X-HostPages-Lang": "en" } });
  assert.equal((await json(anonymous)).error, "Please sign in with Yihe MES.");
  const share = await h.client().get("/link/_api/share/AAAAAAAAAAAA", { headers: { "X-HostPages-Lang": "en" } });
  assert.deepEqual(await json(share), { error: "This share does not exist or is no longer available.", code: "share_not_found" });
});
