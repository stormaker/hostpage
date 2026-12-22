/** 文件安全扫描：内置规则（网站 / 网盘）、审计记录、英文提示，以及可选的 ClamAV（模拟 clamd）。 */
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { deflateSync, gzipSync } from "node:zlib";
import { makeRar, makeZip } from "./archives.ts";
import { form, json, setup, type Client, type Harness } from "./helpers.ts";

const EICAR = "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";
const PE = Buffer.concat([Buffer.from("MZ\x90\x00", "latin1"), Buffer.alloc(200)]);
const OLE_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

let h: Harness;
beforeEach(async () => { h = await setup(); });
afterEach(() => h.cleanup());

type Content = string | Uint8Array;

function drive(client: Client, files: [Content, string][], mode: "file" | "folder" = files.length > 1 ? "folder" : "file") {
  return client.change("POST", "drive", {
    body: form([["name", "scan"], ["shared", "1"], ["password", ""], ["mode", mode],
      ...files.map(([data, name]): [string, [Uint8Array | string, string]] => ["files", [data instanceof Uint8Array ? new Uint8Array(data) : data, name]])]),
  });
}

function site(client: Client, files: [Content, string][]) {
  return client.change("POST", "sites", {
    body: form([["name", "scan"], ["slug", ""], ["mode", "folder"],
      ...files.map(([data, name]): [string, [Uint8Array | string, string]] => ["files", [data instanceof Uint8Array ? new Uint8Array(data) : data, name]])]),
  });
}

function tarGz(entries: [string, string][]): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, data] of entries) {
    const header = Buffer.alloc(512);
    header.write(name, 0, "utf8");
    header.write("0000644\0", 100);
    header.write(Buffer.byteLength(data).toString(8).padStart(11, "0") + "\0", 124);
    header.write("ustar\0", 257);
    header.write("00", 263);
    const body = Buffer.alloc(Math.ceil(Buffer.byteLength(data) / 512) * 512);
    body.write(data);
    blocks.push(header, body);
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

function pdf(body: string, streams: string[] = []): Buffer {
  const parts = [Buffer.from(`%PDF-1.7\n1 0 obj\n<< ${body} >>\nendobj\n`, "latin1")];
  streams.forEach((content, index) => {
    const data = deflateSync(Buffer.from(content, "latin1"));
    parts.push(Buffer.from(`${index + 2} 0 obj\n<< /Type /ObjStm /Filter /FlateDecode /Length ${data.length} >>\nstream\n`, "latin1"),
      data, Buffer.from("\nendstream\nendobj\n", "latin1"));
  });
  parts.push(Buffer.from("%%EOF\n", "latin1"));
  return Buffer.concat(parts);
}

async function expectBlocked(response: Response, reason: RegExp, label: string) {
  const text = await response.text();
  assert.equal(response.status, 422, `${label}: ${text}`);
  assert.match(JSON.parse(text).error, /^安全扫描未通过：/, label);
  assert.match(JSON.parse(text).error, reason, label);
}

test("drive: blocks malware test files, disguised executables, macros, active PDFs and risky archives", async () => {
  const docx = (macro: boolean) => makeZip([{ name: "[Content_Types].xml", data: "<Types/>" }, { name: "word/document.xml", data: "<w/>" },
    ...(macro ? [{ name: "word/vbaProject.bin", data: "VBA" }] : [])]);
  const blocked: [string, [Content, string][], RegExp][] = [
    ["eicar", [[EICAR, "readme.txt"]], /EICAR/],
    ["PE as image", [[PE, "photo.jpg"]], /可执行程序/],
    ["bidi name", [["hello", "invoice‮fdp.txt"]], /方向控制字符/],
    ["docm", [[docx(true), "报告.docx"]], /宏/],
    ["xls OLE macro", [[Buffer.concat([OLE_MAGIC, Buffer.alloc(100), Buffer.from("_VBA_PROJECT", "utf16le")]), "data.xls"]], /宏/],
    ["pdf javascript", [[pdf("/OpenAction 2 0 R /JavaScript (app.alert(1))"), "a.pdf"]], /PDF/],
    ["pdf hex-escaped name", [[pdf("/AA << /O << /S /J#61vaScript /JS (x) >> >>"), "b.pdf"]], /PDF/],
    ["pdf launch in compressed object stream", [[pdf("/Type /Catalog", ["<< /S /Launch /F (cmd.exe) >>"]), "c.pdf"]], /PDF/],
    ["zip with exe", [[makeZip([{ name: "docs/setup.exe", data: "x" }]), "tools.zip"]], /压缩包内包含/],
    ["nested zip with exe", [[makeZip([{ name: "inner.zip", data: makeZip([{ name: "a.scr", data: "x" }]) }]), "outer.zip"]], /压缩包内包含/],
    ["zip with macro docx", [[makeZip([{ name: "x.docm", data: docx(true) }]), "office.zip"]], /宏/],
    ["encrypted zip", [[makeZip([{ name: "a.txt", data: "x", encrypted: true }]), "secret.zip"]], /加密/],
    ["rar with exe", [[makeRar([{ name: "bin/tool.exe", data: "x" }]), "tools.rar"]], /压缩包内包含/],
    ["tar.gz with script", [[tarGz([["pkg/run.sh", "echo"]]), "pkg.tar.gz"]], /压缩包内包含/],
    ["7z", [[Buffer.from("7z\xbc\xaf\x27\x1c\x00\x04", "latin1"), "a.7z"]], /无法检查/],
    ["iso", [["CD001", "setup.iso"]], /镜像/],
    ["html with script", [["<html><script>location='https://evil'</script></html>", "invoice.html"]], /脚本/],
    ["svg with handler", [['<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>', "logo.svg"]], /脚本/],
    ["folder hides eicar", [["ok", "a.txt"], [EICAR, "deep/b.txt"]], /deep\/b\.txt/],
  ];
  for (const [label, files, reason] of blocked) await expectBlocked(await drive(h.publisher, files), reason, label);

  const allowed: [string, [Content, string][]][] = [
    ["plain docx", [[docx(false), "合同.docx"]]],
    ["plain OLE doc", [[Buffer.concat([OLE_MAGIC, Buffer.alloc(200)]), "old.doc"]]],
    ["plain pdf", [[pdf("/Type /Catalog /OpenAction [3 0 R /Fit]"), "manual.pdf"]]],
    ["zip of documents", [[makeZip([{ name: "a.pdf", data: "%PDF-1.4" }, { name: "b.csv", data: "1,2" }]), "docs.zip"]]],
    ["tar.gz of data", [[tarGz([["data/a.csv", "1,2"]]), "data.tgz"]]],
    ["static html", [["<html><body><h1>报价单</h1><a href='https://example.com'>link</a></body></html>", "quote.html"]]],
    ["image", [[Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]), "a.png"]]],
  ];
  for (const [label, files] of allowed) {
    const response = await drive(h.publisher, files);
    assert.equal(response.status, 201, `${label}: ${await response.text()}`);
  }
  // 被拦截的上传不留文件，并写入审计日志。
  const items = (await json(await h.publisher.get("/link/_api/drive"))).items;
  assert.equal(items.length, allowed.length);
  const audits = h.services.db.all<{ action: string; actor_id: number }>("SELECT action, actor_id FROM audit WHERE action LIKE 'scan_blocked:%'");
  assert.ok(audits.some((row) => row.action === "scan_blocked:drive:eicar" && row.actor_id === h.publisherId));
  assert.ok(audits.some((row) => row.action === "scan_blocked:drive:macro"));
});

test("sites: block test viruses and disguised executables, allow scripts in sandboxed pages", async () => {
  await expectBlocked(await site(h.publisher, [["<h1>x</h1>", "index.html"], [EICAR, "js/app.js"]]), /EICAR/, "eicar");
  await expectBlocked(await site(h.publisher, [["<h1>x</h1>", "index.html"], [PE, "img/logo.png"]]), /可执行程序/, "PE as png");
  const ok = await site(h.publisher, [["<h1>x</h1><script>console.log(1)</script>", "index.html"], ["alert(1)", "app.js"]]);
  assert.equal(ok.status, 201);
  const siteId = (await json(ok)).site.id;
  // 文件管理的上传和在线编辑同样经过扫描。
  await expectBlocked(await h.publisher.change("POST", `sites/${siteId}/files`, {
    body: form([["dir", "img"], ["files", [new Uint8Array(PE), "x.png"]]]),
  }), /可执行程序/, "file manager upload");
  await expectBlocked(await h.publisher.change("PUT", `sites/${siteId}/files/content`, {
    json: { path: "eicar.txt", content: EICAR },
  }), /EICAR/, "file manager edit");
  // 压缩包上传解压后扫描。
  await expectBlocked(await h.publisher.change("POST", "sites", {
    body: form([["name", "z"], ["slug", ""], ["mode", "archive"],
      ["files", [new Uint8Array(makeZip([{ name: "index.html", data: "x" }, { name: "a.js", data: EICAR }])), "s.zip"]]]),
  }), /EICAR/, "archive");
  assert.equal((await json(await h.publisher.get("/link/_api/sites"))).sites.length, 1);
});

test("scan failures are translated for English clients", async () => {
  const response = await h.publisher.change("POST", "drive", {
    headers: { "X-HostPages-Lang": "en" },
    body: form([["name", "x"], ["mode", "file"], ["files", [EICAR, "readme.txt"]]]),
  });
  assert.equal((await json(response)).error, "Security scan failed: readme.txt (EICAR test virus detected).");
});

/** 模拟 clamd：内容包含 MALWARE-SAMPLE 时报毒。 */
function fakeClamd(socketPath: string): net.Server {
  return net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    let payload = Buffer.alloc(0);
    let commandDone = false;
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!commandDone) {
        const end = buffer.indexOf(0);
        if (end < 0) return;
        assert.equal(buffer.subarray(0, end).toString(), "zINSTREAM");
        buffer = buffer.subarray(end + 1);
        commandDone = true;
      }
      while (buffer.length >= 4) {
        const size = buffer.readUInt32BE(0);
        if (size === 0) {
          socket.end(payload.includes("MALWARE-SAMPLE") ? "stream: Win.Test.Fake-1 FOUND\0" : "stream: OK\0");
          return;
        }
        if (buffer.length < 4 + size) return;
        payload = Buffer.concat([payload, buffer.subarray(4, 4 + size)]);
        buffer = buffer.subarray(4 + size);
      }
    });
  });
}

test("optional ClamAV: detections block uploads, outages fail closed", async () => {
  h.cleanup();
  const socketPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "clamd-")), "clamd.sock");
  const server = fakeClamd(socketPath);
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  process.env.HOSTPAGES_CLAMD_SOCKET = socketPath;
  try {
    h = await setup();
    assert.equal((await drive(h.publisher, [["clean report", "a.txt"]])).status, 201);
    await expectBlocked(await drive(h.publisher, [["xx MALWARE-SAMPLE xx", "b.txt"]]), /杀毒引擎检测到恶意软件：Win\.Test\.Fake-1/, "clamd");
    h.cleanup();
    process.env.HOSTPAGES_CLAMD_SOCKET = socketPath + ".missing";
    h = await setup();
    assert.equal((await drive(h.publisher, [["clean", "c.txt"]])).status, 503);
  } finally {
    delete process.env.HOSTPAGES_CLAMD_SOCKET;
    server.close();
  }
});
