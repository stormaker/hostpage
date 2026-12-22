/**
 * 只读扫描现有数据：node scan.mjs [数据目录，默认 /var/lib/hostpages]
 * 对当前上线的网站版本按“网站”规则、对网盘文件按“网盘”规则扫描，只输出报告，不修改任何文件。
 * 有问题时退出码为 1。
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { unrarWasm } from "./archive.ts";
import { REASONS, scanFile, type ScanContext } from "./scanner.ts";

const data = path.resolve(process.argv[2] ?? "/var/lib/hostpages");
const db = new DatabaseSync(path.join(data, "hostpages.sqlite"), { readOnly: true });

function files(root: string, prefix = ""): string[] {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(path.join(root, prefix), { withFileTypes: true }).flatMap((entry) => {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? files(root, relative) : entry.isFile() ? [relative] : [];
  });
}

let scanned = 0;
const findings: string[] = [];

async function scan(label: string, root: string, context: ScanContext): Promise<void> {
  for (const relative of files(root)) {
    scanned += 1;
    const reason = await scanFile(path.join(root, ...relative.split("/")), relative, context, unrarWasm);
    if (reason) findings.push(`${label}\t${relative}\t${reason}\t${REASONS[reason].zh}`);
  }
}

const sites = db.prepare("SELECT id, slug, name, state, version FROM sites").all() as { id: number; slug: string; name: string; state: string; version: string }[];
for (const site of sites) await scan(`site #${site.id} /link/${site.slug}/ (${site.state})`, path.join(data, "releases", site.version), "site");
const items = db.prepare("SELECT id, name, state, shared, storage FROM drive_items").all() as { id: number; name: string; state: string; shared: number; storage: string }[];
for (const item of items) await scan(`drive #${item.id} ${item.name} (${item.state}${item.shared ? ", shared" : ""})`, path.join(data, "drive", item.storage), "drive");

console.log(`scanned ${scanned} files in ${sites.length} sites and ${items.length} drive items`);
if (findings.length) {
  console.log(`${findings.length} finding(s):`);
  for (const line of findings) console.log(line);
  process.exitCode = 1;
} else {
  console.log("no findings");
}
