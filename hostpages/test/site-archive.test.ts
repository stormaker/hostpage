/** 压缩包（zip / rar）上传并解压为网站目录。 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { makeRar, makeZip, type ZipEntry } from "./archives.ts";
import { form, json, setup, type Client, type Harness } from "./helpers.ts";

let h: Harness;
beforeEach(async () => { h = await setup(); });
afterEach(() => h.cleanup());

function publish(client: Client, archive: Buffer, filename: string, slug = "", target = "sites") {
  return client.change("POST", target, {
    body: form([["name", "压缩包站点"], ["slug", slug], ["mode", "archive"], ["files", [new Uint8Array(archive), filename]]]),
  });
}

const page = async (target: string) => {
  const response = await h.client().get(target);
  return { status: response.status, text: await response.text() };
};
const leftovers = () => fs.readdirSync(path.join(h.services.config.data, "releases"))
  .flatMap((version) => fs.readdirSync(path.join(h.services.config.data, "releases", version)))
  .filter((name) => name.startsWith("."));

test("zip at root publishes directly; GBK names decode; junk is skipped", async () => {
  const gbkName = Uint8Array.from([0xb9, 0xd8, 0xd3, 0xda, 0x2e, 0x68, 0x74, 0x6d, 0x6c]); // 「关于.html」（GBK，无 UTF-8 标志）
  const zip = makeZip([
    { name: "index.html", data: '<link rel="stylesheet" href="css/a.css"><h1>zip</h1>' },
    { name: "css/", data: "" },
    { name: "css/a.css", data: "h1{}" },
    { name: "图片/标志.svg", data: "<svg/>" },
    { name: gbkName, data: "<p>关于</p>" },
    { name: "__MACOSX/._index.html", data: "junk" },
    { name: ".DS_Store", data: "junk" },
    { name: "README.md", data: "# readme" },
    { name: "link-to-etc", data: "/etc/passwd", symlink: true },
  ]);
  const result = await publish(h.publisher, zip, "site.zip", "zip-site");
  assert.equal(result.status, 201, await result.clone().text());
  assert.equal((await json(result)).skipped, 4);
  assert.match((await page("/link/zip-site/")).text, /zip/);
  assert.equal((await page("/link/zip-site/css/a.css")).text, "h1{}");
  assert.equal((await page("/link/zip-site/" + encodeURIComponent("图片") + "/" + encodeURIComponent("标志.svg"))).status, 200);
  assert.equal((await page("/link/zip-site/" + encodeURIComponent("关于.html"))).text, "<p>关于</p>");
  assert.equal((await page("/link/zip-site/README.md")).status, 404);
  assert.deepEqual(leftovers(), []);
});

test("rar inside a wrapper folder is unwrapped; update replaces content", async () => {
  const rar = makeRar([
    { name: "dist/index.html", data: "<h1>rar v1</h1>" },
    { name: "dist/assets/app.js", data: "console.log(1)" },
  ]);
  const created = await publish(h.publisher, rar, "build.RAR", "rar-site");
  assert.equal(created.status, 201, await created.clone().text());
  const site = (await json(created)).site;
  assert.match((await page("/link/rar-site/")).text, /rar v1/);
  assert.equal((await page("/link/rar-site/assets/app.js")).text, "console.log(1)");
  const files = (await json(await h.publisher.get(`/link/_api/sites/${site.id}/files`))).files;
  assert.deepEqual(files.map((file: { path: string }) => file.path), ["assets/app.js", "index.html"]);

  const updated = await publish(h.publisher, makeZip([{ name: "v2/index.html", data: "<h1>v2</h1>" }]), "v2.zip", "", `sites/${site.id}/publish`);
  assert.equal(updated.status, 200);
  assert.match((await page("/link/rar-site/")).text, /v2/);
  assert.equal((await page("/link/rar-site/assets/app.js")).status, 404);
});

test("unsafe, encrypted, wrong-type and empty archives are rejected without side effects", async () => {
  const cases: [string, Buffer, string][] = [
    ["zip slip", makeZip([{ name: "index.html", data: "x" }, { name: "../../evil.html", data: "x" }]), "a.zip"],
    ["absolute path", makeZip([{ name: "/etc/index.html", data: "x" }]), "a.zip"],
    ["windows drive", makeZip([{ name: "C:\\index.html", data: "x" }]), "a.zip"],
    ["backslash slip", makeZip([{ name: "..\\index.html", data: "x" }]), "a.zip"],
    ["encrypted", makeZip([{ name: "index.html", data: "x", encrypted: true } as ZipEntry]), "a.zip"],
    ["rar slip", makeRar([{ name: "../index.html", data: "x" }]), "a.rar"],
    ["no index", makeZip([{ name: "about.html", data: "x" }]), "a.zip"],
    ["only junk", makeZip([{ name: "README.md", data: "x" }]), "a.zip"],
    ["not an archive", Buffer.from("<h1>hello</h1>"), "fake.zip"],
    ["wrong extension", makeZip([{ name: "index.html", data: "x" }]), "site.7z"],
    ["duplicate after unwrap", makeZip([{ name: "index.html", data: "a" }, { name: "index.html", data: "b" }]), "a.zip"],
  ];
  for (const [label, archive, filename] of cases) {
    const result = await publish(h.publisher, archive, filename);
    assert.equal(result.status, 422, `${label}: ${await result.clone().text()}`);
  }
  assert.equal((await json(await h.publisher.get("/link/_api/sites"))).sites.length, 0);
  assert.deepEqual(fs.readdirSync(path.join(h.services.config.data, "releases")), []);
  assert.equal(fs.existsSync(path.join(h.services.config.data, "evil.html")), false);
});

test("extracted size is limited (zip bomb style archive)", async () => {
  // 每个文件 30 MiB，deflate 后只有几十 KB；四个解出来超过 100 MiB。
  const big = Buffer.alloc(30 * 1024 * 1024, 0x61);
  const zip = makeZip([{ name: "index.html", data: "x" },
    ...["a", "b", "c", "d"].map((name) => ({ name: name + ".txt", data: big, deflate: true }))]);
  assert.ok(zip.length < 1024 * 1024);
  const result = await publish(h.publisher, zip, "bomb.zip");
  assert.equal(result.status, 413);
  assert.deepEqual(fs.readdirSync(path.join(h.services.config.data, "releases")), []);
  // 正常的压缩内容可以发布。
  const ok = await publish(h.publisher, makeZip([{ name: "index.html", data: "<h1>deflated</h1>".repeat(100), deflate: true }]), "ok.zip", "deflate-site");
  assert.equal(ok.status, 201);
  assert.match((await page("/link/deflate-site/")).text, /deflated/);
});
