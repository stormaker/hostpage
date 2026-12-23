import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { Client, form, json, setup, type Harness } from "./helpers.ts";

let h: Harness;
beforeEach(async () => { h = await setup(); });
afterEach(() => h.cleanup());

type Entry = [string, string | [Uint8Array | string, string]];

function uploadDrive(client: Client, mode: "file" | "folder", files: [Uint8Array | string, string][],
  options: { name?: string; password?: string; shared?: "0" | "1" } = {}) {
  const entries: Entry[] = [["name", options.name ?? "资料"], ["shared", options.shared ?? "1"],
    ["password", options.password ?? ""], ["mode", mode], ...files.map((file): Entry => ["files", file])];
  return client.change("POST", "drive", { body: form(entries) });
}

function tokenOf(item: { url: string }): string {
  return item.url.split("/").pop()!;
}

function driveDirs(): string[] {
  return fs.readdirSync(path.join(h.services.config.data, "drive"));
}

async function unlock(client: Client, token: string, password: string): Promise<Response> {
  const info = await json(await client.get(`/link/_api/share/${token}`));
  return client.open(`/link/_api/share/${token}/unlock`, {
    method: "POST", json: { password }, headers: { "X-CSRF-Token": info.csrf, "X-Real-IP": "203.0.113.9" },
  });
}

test("password-protected file share: lock, unlock, download and range", async () => {
  const created = await uploadDrive(h.publisher, "file", [["季度报告内容", "报告.pdf"]], { name: "季度报告", password: "abcd1234" });
  assert.equal(created.status, 201);
  const item = (await json(created)).item;
  assert.equal(item.kind, "file");
  assert.equal(item.protected, true);
  assert.equal(item.password, "abcd1234");
  assert.equal(item.shared, true);
  assert.match(item.url, /^https:\/\/hostpages\.example\.com\/link\/_share\/[A-Za-z0-9_-]{12}$/);
  const token = tokenOf(item);

  const page = await h.client().get(`/link/_share/${token}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /share\.js/);

  const visitor = h.client();
  const info = await json(await visitor.get(`/link/_api/share/${token}`));
  assert.equal(info.share.locked, true);
  assert.equal(info.entries, null);
  assert.equal((await visitor.get(`/link/_api/share/${token}/file`, { query: { path: "报告.pdf" } })).status, 403);
  const wrong = await unlock(visitor, token, "wrong-pass");
  assert.equal(wrong.status, 403);
  assert.equal((await json(wrong)).code, "password_incorrect");
  const lockedFile = await visitor.get(`/link/_api/share/${token}/file`, { query: { path: "报告.pdf" } });
  assert.equal((await json(lockedFile)).code, "password_required");
  assert.equal((await unlock(visitor, token, "abcd1234")).status, 200);
  const opened = await json(await visitor.get(`/link/_api/share/${token}`));
  assert.equal(opened.share.locked, false);
  assert.deepEqual(opened.entries, [{ path: "报告.pdf", size: Buffer.byteLength("季度报告内容") }]);

  const download = await visitor.get(`/link/_api/share/${token}/file`, { query: { path: "报告.pdf" } });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-type"), "application/octet-stream");
  assert.match(download.headers.get("content-disposition")!, /^attachment; .*filename\*=UTF-8''%E6%8A%A5%E5%91%8A\.pdf$/);
  assert.equal(download.headers.get("x-content-type-options"), "nosniff");
  assert.equal(await download.text(), "季度报告内容");
  const partial = await visitor.get(`/link/_api/share/${token}/file`, { query: { path: "报告.pdf" }, headers: { Range: "bytes=0-2" } });
  assert.equal(partial.status, 206);
  assert.equal(await partial.text(), "季");

  for (const bad of ["../hostpages.sqlite", "../../session.key", "/etc/passwd", "报告.pdf/x", ""]) {
    assert.equal((await visitor.get(`/link/_api/share/${token}/file`, { query: { path: bad } })).status, 404, bad);
  }

  // 修改密码后，已验证的访客需要重新输入。
  assert.equal((await h.publisher.change("PATCH", `drive/${item.id}`, { json: { password: "new-pass" } })).status, 200);
  assert.equal((await json(await visitor.get(`/link/_api/share/${token}`))).share.locked, true);
  // 所有者和管理员可以查看当前密码（加密保存，数据库中无明文）；访客接口不返回密码。
  const listed = (await json(await h.publisher.get("/link/_api/drive"))).items[0];
  assert.equal(listed.password, "new-pass");
  assert.equal((await json(await h.admin.get("/link/_api/drive"))).items[0].password, "new-pass");
  assert.equal(JSON.stringify(await json(await h.client().get(`/link/_api/share/${token}`))).includes("new-pass"), false);
  const stored = h.services.db.get<{ password_hash: string; password_secret: string }>(
    "SELECT password_hash,password_secret FROM drive_items WHERE id=?", item.id)!;
  assert.equal(`${stored.password_hash}${stored.password_secret}`.includes("new-pass"), false);
  // 升级前只有哈希的旧数据：仍受密码保护，但无法查看明文。
  h.services.db.run("UPDATE drive_items SET password_secret=NULL WHERE id=?", item.id);
  const legacy = (await json(await h.publisher.get("/link/_api/drive"))).items[0];
  assert.equal(legacy.protected, true);
  assert.equal(legacy.password, null);
  // 所有者免密。
  assert.equal((await json(await h.publisher.get(`/link/_api/share/${token}`))).share.locked, false);
  // 取消密码后公开。
  assert.equal((await h.publisher.change("PATCH", `drive/${item.id}`, { json: { password: null } })).status, 200);
  assert.equal((await json(await h.client().get(`/link/_api/share/${token}`))).share.locked, false);
  assert.equal((await json(await h.publisher.get("/link/_api/drive"))).items[0].password, null);
});

test("unlock attempts are rate limited per client", async () => {
  const item = (await json(await uploadDrive(h.publisher, "file", [["x", "a.txt"]], { password: "secret-1" }))).item;
  const token = tokenOf(item);
  const visitor = h.client();
  for (let attempt = 0; attempt < 10; attempt += 1) assert.equal((await unlock(visitor, token, "nope-" + attempt)).status, 403);
  assert.equal((await unlock(visitor, token, "secret-1")).status, 429);
});

test("folder upload keeps structure and downloads as a valid zip", async () => {
  const created = await uploadDrive(h.publisher, "folder", [["a", "docs/readme.txt"], ["bb", "docs/图片/b.png"], ["", "empty.csv"]],
    { name: "项目资料" });
  assert.equal(created.status, 201);
  const item = (await json(created)).item;
  assert.equal(item.files, 3);
  assert.equal(item.size, 3);
  const token = tokenOf(item);
  const visitor = h.client();
  const info = await json(await visitor.get(`/link/_api/share/${token}`));
  assert.deepEqual(info.entries.map((entry: { path: string }) => entry.path), ["docs/readme.txt", "docs/图片/b.png", "empty.csv"]);
  assert.equal(await (await visitor.get(`/link/_api/share/${token}/file`, { query: { path: "docs/图片/b.png" } })).text(), "bb");

  const archive = await visitor.get(`/link/_api/share/${token}/archive`);
  assert.equal(archive.status, 200);
  assert.equal(archive.headers.get("content-type"), "application/zip");
  const zip = Buffer.from(await archive.arrayBuffer());
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.equal(zip.readUInt16LE(end + 10), 3);
  let offset = zip.readUInt32LE(end + 16);
  const names: string[] = [];
  for (let index = 0; index < 3; index += 1) {
    assert.equal(zip.readUInt32LE(offset), 0x02014b50);
    const length = zip.readUInt16LE(offset + 28);
    const local = zip.readUInt32LE(offset + 42);
    const name = zip.subarray(offset + 46, offset + 46 + length).toString();
    names.push(name);
    const size = zip.readUInt32LE(offset + 24);
    const dataStart = local + 30 + zip.readUInt16LE(local + 26);
    if (name === "docs/readme.txt") assert.equal(zip.subarray(dataStart, dataStart + size).toString(), "a");
    offset += 46 + length;
  }
  assert.deepEqual(names, ["docs/readme.txt", "docs/图片/b.png", "empty.csv"]);
  // 单文件分享没有打包下载。
  const single = (await json(await uploadDrive(h.publisher, "file", [["x", "a.txt"]]))).item;
  assert.equal((await visitor.get(`/link/_api/share/${tokenOf(single)}/archive`)).status, 404);
});

test("executables, scripts and hidden paths are rejected and leave no files", async () => {
  const cases: [string, [Uint8Array | string, string][], "file" | "folder"][] = [
    ["exe name", [["hello", "setup.exe"]], "file"],
    ["trailing dot", [["hello", "setup.exe."]], "file"],
    ["script", [["alert(1)", "run.JS"]], "file"],
    ["apk", [["zip", "app.apk"]], "file"],
    ["PE magic", [[new Uint8Array([0x4d, 0x5a, 0x90, 0x00]), "notes.txt"]], "file"],
    ["ELF magic", [[new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2]), "data.dat"]], "file"],
    ["shebang", [["#!/bin/sh\nrm -rf /", "readme.md"]], "file"],
    ["nested script", [["ok", "docs/a.txt"], ["echo", "docs/tools/build.sh"]], "folder"],
    ["hidden", [["ok", "docs/.env"]], "folder"],
    ["traversal", [["ok", "../escape.txt"]], "folder"],
  ];
  for (const [label, files, mode] of cases) {
    const result = await uploadDrive(h.publisher, mode, files);
    assert.equal(result.status, 422, label);
    assert.ok((await json(result)).error, label);
  }
  assert.deepEqual(driveDirs(), []);
  assert.equal(fs.existsSync(path.join(h.services.config.data, "escape.txt")), false);
  assert.equal((await json(await h.publisher.get("/link/_api/drive"))).items.length, 0);
});

test("upload validation: password rules, permissions and mode", async () => {
  assert.equal((await uploadDrive(h.publisher, "file", [["x", "a.txt"]], { password: "abc" })).status, 422);
  assert.equal((await uploadDrive(h.publisher, "file", [["x", "a.txt"]], { password: " spaced " })).status, 422);
  assert.equal((await uploadDrive(h.publisher, "file", [["x", "a.txt"], ["y", "b.txt"]])).status, 422);
  assert.equal((await uploadDrive(h.publisher, "file", [["x", "a.txt"]], { name: "" })).status, 422);
  assert.equal((await uploadDrive(h.client(), "file", [["x", "a.txt"]])).status, 401); // 匿名未登录
  assert.equal((await h.admin.change("PATCH", `users/${h.publisherId}`, { json: { can_publish: false } })).status, 200);
  assert.equal((await uploadDrive(h.publisher, "file", [["x", "a.txt"]])).status, 403);
  assert.deepEqual(driveDirs(), []);
});

test("sharing toggle, ownership and admin suspension", async () => {
  const item = (await json(await uploadDrive(h.publisher, "file", [["x", "a.txt"]], { shared: "0" }))).item;
  const token = tokenOf(item);
  assert.equal(item.shared, false);
  assert.equal((await h.client().get(`/link/_api/share/${token}`)).status, 404);
  assert.equal((await h.other.get(`/link/_api/share/${token}`)).status, 404);
  assert.equal((await h.publisher.get(`/link/_api/share/${token}`)).status, 200);
  assert.equal((await h.admin.get(`/link/_api/share/${token}`)).status, 200);

  // 其他发布者看不到、改不了、删不掉。
  assert.equal((await json(await h.other.get("/link/_api/drive"))).items.length, 0);
  assert.equal((await h.other.change("PATCH", `drive/${item.id}`, { json: { shared: true } })).status, 404);
  assert.equal((await h.other.change("DELETE", `drive/${item.id}`)).status, 404);
  assert.equal((await json(await h.admin.get("/link/_api/drive"))).items.length, 1);

  assert.equal((await h.publisher.change("PATCH", `drive/${item.id}`, { json: { shared: true, name: "公开资料" } })).status, 200);
  assert.equal((await h.client().get(`/link/_api/share/${token}`)).status, 200);
  assert.equal((await h.publisher.change("PATCH", `drive/${item.id}`, { json: { shared: "yes" } })).status, 422);

  assert.equal((await h.publisher.change("POST", `drive/${item.id}/suspend`)).status, 403);
  assert.equal((await h.admin.change("POST", `drive/${item.id}/suspend`)).status, 200);
  assert.equal((await h.client().get(`/link/_api/share/${token}`)).status, 404);
  assert.equal((await h.publisher.get(`/link/_api/share/${token}`)).status, 404);
  assert.equal((await h.publisher.change("PATCH", `drive/${item.id}`, { json: { name: "x" } })).status, 409);
  assert.equal((await h.publisher.change("DELETE", `drive/${item.id}`)).status, 409);
  assert.equal((await h.admin.change("POST", `drive/${item.id}/unlock`)).status, 200);
  assert.equal((await h.client().get(`/link/_api/share/${token}`)).status, 200);

  const qr = await h.publisher.get(item.qr_url);
  assert.deepEqual([...new Uint8Array(await qr.arrayBuffer()).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

  assert.equal(driveDirs().length, 1);
  assert.equal((await h.publisher.change("DELETE", `drive/${item.id}`)).status, 200);
  assert.deepEqual(driveDirs(), []);
  assert.equal((await h.client().get(`/link/_api/share/${token}`)).status, 404);
});

test("share tokens are validated and the share page is not a site route", async () => {
  assert.equal((await h.client().get("/link/_share/short")).status, 404);
  assert.equal((await h.client().get("/link/_api/share/..%2F..%2Fx")).status, 404);
  const unknown = await h.client().get("/link/_api/share/AAAAAAAAAAAA");
  assert.equal(unknown.status, 404);
  const body = await json(unknown);
  assert.equal(body.error, "分享不存在或已取消");
  assert.equal(body.code, "share_not_found");
});
