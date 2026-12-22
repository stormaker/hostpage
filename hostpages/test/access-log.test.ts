/** 网站访问与下载记录：记录口径、内部访问标记、权限范围、筛选、分页与 Excel 导出。 */
import assert from "node:assert/strict";
import yauzl from "yauzl";
import { afterEach, beforeEach, test } from "node:test";
import { form, json, setup, type Harness } from "./helpers.ts";

let h: Harness;
beforeEach(async () => { h = await setup(); });
afterEach(() => h.cleanup());

const visitor = { "X-Real-IP": "203.0.113.20", "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) AppleWebKit Mobile MicroMessenger/8.0" };

test("site views, password attempts and drive downloads are recorded", async () => {
  const created = await h.publisher.change("POST", "sites", {
    body: form([["slug", "log-site"], ["name", "Log"], ["mode", "folder"], ["files", ["<h1>x</h1>", "index.html"]],
      ["files", ["p{}", "a.css"]], ["files", ["<p>about</p>", "about.html"]]]),
  });
  const siteId = (await json(created)).site.id;
  const anon = h.client();
  await anon.get("/link/log-site/", { headers: { ...visitor, Referer: "https://weixin.qq.com/s/abc" } });
  await anon.get("/link/log-site/about.html", { headers: visitor });
  await anon.get("/link/log-site/a.css", { headers: visitor }); // 子资源不记录
  await anon.open("/link/log-site/", { method: "HEAD", headers: visitor }); // HEAD 不记录
  await h.publisher.get("/link/log-site/"); // 所有者访问，标记为内部

  const drive = await h.publisher.change("POST", "drive", {
    body: form([["name", "资料"], ["shared", "1"], ["password", "pass-1234"], ["mode", "folder"],
      ["files", ["hello", "docs/a.txt"]], ["files", ["world", "b.txt"]]]),
  });
  const item = (await json(drive)).item;
  const token = item.url.split("/").pop();
  const sharer = h.client();
  await sharer.get(`/link/_api/share/${token}`, { headers: visitor });
  await sharer.change("POST", `share/${token}/unlock`, { json: { password: "wrong-one" }, headers: visitor });
  await sharer.change("POST", `share/${token}/unlock`, { json: { password: "pass-1234" }, headers: visitor });
  await sharer.get(`/link/_api/share/${token}`, { headers: visitor });
  await sharer.get(`/link/_api/share/${token}/file`, { query: { path: "docs/a.txt" }, headers: visitor });
  await sharer.get(`/link/_api/share/${token}/file`, { query: { path: "docs/a.txt" }, headers: { ...visitor, Range: "bytes=2-" } }); // 续传分段不记
  await sharer.get(`/link/_api/share/${token}/archive`, { headers: visitor });

  const result = await json(await h.admin.get("/link/_api/access", { query: { days: 1 } }));
  const kinds = result.records.map((record: { kind: string }) => record.kind).reverse();
  assert.deepEqual(kinds, ["site_view", "site_view", "share_locked", "share_unlock_failed", "share_unlock", "share_view",
    "share_download", "share_archive"]);
  assert.deepEqual(result.summary, { total: 8, views: 3, visitors: 1, downloads: 2, failed: 1 });
  const first = result.records.at(-1);
  assert.equal(first.ip, "203.0.113.20");
  assert.equal(first.referer, "weixin.qq.com");
  assert.deepEqual(first.agent, { browser: "WeChat", device: "iPhone", bot: false });
  assert.deepEqual(first.target, { type: "site", id: siteId, name: "Log", slug: "log-site" });
  assert.equal(result.records.find((r: { kind: string }) => r.kind === "share_download").path, "docs/a.txt");

  // 含内部访问时多出所有者本人的一次访问。
  const withInternal = await json(await h.admin.get("/link/_api/access", { query: { days: 1, internal: 1 } }));
  assert.equal(withInternal.summary.total, 9);
  assert.equal(withInternal.records.find((r: { internal: boolean }) => r.internal).user, "alice");

  // 筛选：按对象、类型分组、搜索。
  const siteOnly = await json(await h.admin.get("/link/_api/access", { query: { days: 1, target: `site:${siteId}` } }));
  assert.equal(siteOnly.summary.total, 2);
  const downloads = await json(await h.admin.get("/link/_api/access", { query: { days: 1, group: "downloads" } }));
  assert.equal(downloads.summary.total, 2);
  const search = await json(await h.admin.get("/link/_api/access", { query: { days: 1, q: "about" } }));
  assert.equal(search.records.length, 1);
  assert.equal(search.daily.length, 1);
  assert.equal((await h.admin.get("/link/_api/access", { query: { days: 999 } })).status, 422);
  assert.equal((await h.admin.get("/link/_api/access", { query: { target: "x" } })).status, 422);
});

test("publishers only see records of their own sites and files; anonymous users see nothing", async () => {
  await h.publisher.change("POST", "sites", { body: form([["slug", "alice-site"], ["name", "A"], ["mode", "html"], ["files", ["x", "a.html"]]]) });
  await h.other.change("POST", "sites", { body: form([["slug", "bob-site"], ["name", "B"], ["mode", "html"], ["files", ["x", "b.html"]]]) });
  await h.client().get("/link/alice-site/", { headers: visitor });
  await h.client().get("/link/bob-site/", { headers: visitor });
  const alice = await json(await h.publisher.get("/link/_api/access"));
  assert.deepEqual(alice.records.map((r: { target: { name: string } }) => r.target.name), ["A"]);
  const bob = await json(await h.other.get("/link/_api/access"));
  assert.deepEqual(bob.records.map((r: { target: { name: string } }) => r.target.name), ["B"]);
  assert.equal((await json(await h.admin.get("/link/_api/access"))).records.length, 2);
  assert.equal((await h.client().get("/link/_api/access")).status, 401);
  assert.equal((await h.client().get("/link/_api/access.xlsx")).status, 401);
});

test("pagination and Excel export (formula-safe)", async () => {
  await h.publisher.change("POST", "sites", { body: form([["slug", "busy-site"], ["name", "=HYPERLINK(\"x\")"], ["mode", "html"], ["files", ["x", "a.html"]]]) });
  for (let index = 0; index < 55; index += 1) await h.client().get("/link/busy-site/", { headers: { "X-Real-IP": `198.51.100.${index}` } });
  const first = await json(await h.admin.get("/link/_api/access"));
  assert.equal(first.records.length, 50);
  assert.equal(first.summary.visitors, 55);
  const second = await json(await h.admin.get("/link/_api/access", { query: { before: first.next_before } }));
  assert.equal(second.records.length, 5);
  assert.equal(second.next_before, null);
  const response = await h.admin.get("/link/_api/access.xlsx");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  assert.match(response.headers.get("content-disposition")!, /\.xlsx/);
  const parts = await unzip(Buffer.from(await response.arrayBuffer()));
  assert.deepEqual(Object.keys(parts).sort(), ["[Content_Types].xml", "_rels/.rels", "xl/_rels/workbook.xml.rels",
    "xl/styles.xml", "xl/workbook.xml", "xl/worksheets/sheet1.xml"]);
  const sheet = parts["xl/worksheets/sheet1.xml"]!;
  assert.equal(sheet.match(/<row /g)!.length, 56);
  assert.match(sheet, /<t>时间（北京）<\/t>/);
  assert.match(sheet, /<t xml:space="preserve">打开网页<\/t>/);
  // 网站名以 = 开头，仍是文本单元格，不是公式。
  assert.match(sheet, /t="inlineStr"><is><t xml:space="preserve">=HYPERLINK\(&quot;x&quot;\)<\/t>/);
  assert.doesNotMatch(sheet, /<f>/);
  assert.match(sheet, /<c r="A2" s="2"><v>\d+\.\d+<\/v><\/c>/); // Excel 日期
  const english = await unzip(Buffer.from(await (await h.admin.get("/link/_api/access.xlsx", { query: { lang: "en" } })).arrayBuffer()));
  assert.match(english["xl/worksheets/sheet1.xml"]!, /<t>Time \(Beijing\)<\/t>.*Page view/s);
  assert.match(english["xl/workbook.xml"]!, /name="Activity"/);
});

function unzip(buffer: Buffer): Promise<Record<string, string>> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (error, zip) => {
      if (error) return reject(error);
      const result: Record<string, string> = {};
      zip.on("entry", (entry: yauzl.Entry) => zip.openReadStream(entry, async (failure, stream) => {
        if (failure) return reject(failure);
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(chunk as Buffer);
        result[entry.fileName] = Buffer.concat(chunks).toString("utf8");
        zip.readEntry();
      }));
      zip.on("end", () => resolve(result));
      zip.on("error", reject);
      zip.readEntry();
    });
  });
}
