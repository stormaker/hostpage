/** 网站文件管理：列表、下载、在线编辑、新建、上传覆盖、重命名、删除，以及权限与版本切换。 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { form, json, setup, type Client, type Harness } from "./helpers.ts";

let h: Harness;
let siteId: number;
beforeEach(async () => {
  h = await setup();
  const created = await h.publisher.change("POST", "sites", {
    body: form([["slug", "files-site"], ["name", "Files"], ["mode", "folder"],
      ["files", ['<link rel="stylesheet" href="./css/a.css"><h1>v1</h1>', "index.html"]],
      ["files", ["h1{color:red}", "css/a.css"]], ["files", ["PNG", "img/logo.png"]]]),
  });
  siteId = (await json(created)).site.id;
});
afterEach(() => h.cleanup());

const files = async (client: Client) => (await json(await client.get(`/link/_api/sites/${siteId}/files`))).files;
const page = async (target: string) => (await h.client().get(target)).text();
const releases = () => fs.readdirSync(path.join(h.services.config.data, "releases"));

test("list, download and edit text files; each edit publishes a new version", async () => {
  assert.deepEqual((await files(h.publisher)).map((entry: { path: string }) => entry.path), ["css/a.css", "img/logo.png", "index.html"]);
  const raw = await h.publisher.get(`/link/_api/sites/${siteId}/files/raw`, { query: { path: "css/a.css" } });
  assert.equal(raw.headers.get("content-disposition"), `attachment; filename="a.css"; filename*=UTF-8''a.css`);
  assert.equal(await raw.text(), "h1{color:red}");

  const content = await json(await h.publisher.get(`/link/_api/sites/${siteId}/files/content`, { query: { path: "index.html" } }));
  assert.match(content.content, /v1/);
  const before = (await json(await h.publisher.get("/link/_api/sites"))).sites[0];
  const saved = await h.publisher.change("PUT", `sites/${siteId}/files/content`, {
    json: { path: "index.html", content: content.content.replace("v1", "v2") },
  });
  assert.equal(saved.status, 200);
  const result = await json(saved);
  assert.equal(result.site.state, "live");
  assert.ok(result.files.some((entry: { path: string }) => entry.path === "index.html"));
  assert.match(await page("/link/files-site/"), /v2/);
  const after = (await json(await h.publisher.get("/link/_api/sites"))).sites[0];
  assert.equal(after.slug, before.slug);

  // 新建文本文件（含新文件夹）。
  assert.equal((await h.publisher.change("PUT", `sites/${siteId}/files/content`, {
    json: { path: "docs/readme.txt", content: "说明" },
  })).status, 200);
  assert.equal(await page("/link/files-site/docs/readme.txt"), "说明");

  // 不可编辑的类型、二进制、不支持的扩展名。
  assert.equal((await h.publisher.get(`/link/_api/sites/${siteId}/files/content`, { query: { path: "img/logo.png" } })).status, 422);
  assert.equal((await h.publisher.change("PUT", `sites/${siteId}/files/content`, { json: { path: "run.sh", content: "x" } })).status, 422);
  assert.equal((await h.publisher.change("PUT", `sites/${siteId}/files/content`, { json: { path: "../x.html", content: "x" } })).status, 422);
});

test("upload into a folder overwrites files; move and delete keep index.html", async () => {
  const uploaded = await h.publisher.change("POST", `sites/${siteId}/files`, {
    body: form([["dir", "css"], ["files", ["h1{color:blue}", "a.css"]], ["files", ["p{}", "b.css"]]]),
  });
  assert.equal(uploaded.status, 200);
  assert.equal(await page("/link/files-site/css/a.css"), "h1{color:blue}");
  assert.equal(await page("/link/files-site/css/b.css"), "p{}");
  assert.equal((await h.publisher.change("POST", `sites/${siteId}/files`, {
    body: form([["dir", ""], ["files", ["x", "evil.exe"]]]),
  })).status, 422);
  const withJunk = await h.publisher.change("POST", `sites/${siteId}/files`, {
    body: form([["dir", "css"], ["files", ["junk", ".DS_Store"]], ["files", ["q{}", "c.css"]]]),
  });
  assert.equal(withJunk.status, 200);
  assert.equal((await json(withJunk)).skipped, 1);
  assert.equal((await page("/link/files-site/css/.DS_Store")), "404 Not Found");

  const moved = await h.publisher.change("POST", `sites/${siteId}/files/move`, { json: { from: "img/logo.png", to: "assets/logo.png" } });
  assert.equal(moved.status, 200);
  const paths = (await json(moved)).files.map((entry: { path: string }) => entry.path);
  assert.ok(paths.includes("assets/logo.png") && !paths.some((p: string) => p.startsWith("img/")));
  assert.equal((await h.publisher.change("POST", `sites/${siteId}/files/move`, { json: { from: "css/a.css", to: "css/b.css" } })).status, 409);
  // 把首页移走会导致没有 index.html，整个修改被拒绝，线上不变。
  assert.equal((await h.publisher.change("POST", `sites/${siteId}/files/move`, { json: { from: "index.html", to: "home.html" } })).status, 422);
  assert.equal((await h.client().get("/link/files-site/")).status, 200);

  assert.equal((await h.publisher.change("DELETE", `sites/${siteId}/files`, { query: { path: "index.html" } })).status, 422);
  assert.equal((await h.publisher.change("DELETE", `sites/${siteId}/files`, { query: { path: "assets/logo.png" } })).status, 200);
  assert.equal((await h.client().get("/link/files-site/assets/logo.png")).status, 404);
  assert.equal((await h.publisher.change("DELETE", `sites/${siteId}/files`, { query: { path: "nope.css" } })).status, 404);
  // 失败的修改不留下多余的版本目录。
  assert.equal(releases().filter((name) => name.endsWith(".upload")).length, 0);
});

test("file management permissions: owner, admin, others, suspended sites", async () => {
  const edit = (client: Client) => client.change("PUT", `sites/${siteId}/files/content`, { json: { path: "a.txt", content: "x" } });
  assert.equal((await h.other.get(`/link/_api/sites/${siteId}/files`)).status, 404);
  assert.equal((await edit(h.other)).status, 404);
  assert.equal((await h.client().get(`/link/_api/sites/${siteId}/files`)).status, 401);
  // 管理员可以管理任何站点的文件。
  assert.equal((await files(h.admin)).length, 3);
  assert.equal((await edit(h.admin)).status, 200);
  // 管理员下架后，所有者不能修改，管理员仍可以。
  assert.equal((await h.admin.change("POST", `sites/${siteId}/suspend`)).status, 200);
  assert.equal((await edit(h.publisher)).status, 409);
  assert.equal((await edit(h.admin)).status, 200);
  assert.equal((await files(h.publisher)).length, 4); // 仍可查看
  // 撤销发布权限后，所有者不能修改。
  assert.equal((await h.admin.change("POST", `sites/${siteId}/unlock`)).status, 200);
  assert.equal((await h.admin.change("PATCH", `users/${h.publisherId}`, { json: { can_publish: false } })).status, 200);
  assert.equal((await edit(h.publisher)).status, 403);
});
