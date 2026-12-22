/** 极简流式 ZIP（STORED，UTF-8 文件名）。单次上传上限 100 MiB，无需 ZIP64。 */
import fs from "node:fs";
import path from "node:path";
import type { Writable } from "node:stream";
import { once } from "node:events";
import { crc32 } from "node:zlib";

function dosDateTime(date: Date): [number, number] {
  const year = Math.max(1980, date.getFullYear());
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return [time, day];
}

async function fileCrc(file: string): Promise<number> {
  let value = 0;
  for await (const chunk of fs.createReadStream(file)) value = crc32(chunk as Buffer, value);
  return value;
}

async function put(output: Writable, chunk: Buffer): Promise<void> {
  if (!output.write(chunk)) await once(output, "drain");
}

export async function createZip(root: string, entries: string[], output: Writable): Promise<void> {
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const file = path.join(root, ...entry.split("/"));
    const stat = fs.statSync(file);
    const name = Buffer.from(entry, "utf8");
    const crc = await fileCrc(file);
    const [time, day] = dosDateTime(stat.mtime);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 文件名
    local.writeUInt16LE(0, 8); // STORED
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(stat.size, 18);
    local.writeUInt32LE(stat.size, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    await put(output, Buffer.concat([local, name]));
    for await (const chunk of fs.createReadStream(file)) await put(output, chunk as Buffer);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(0x031e, 4); // Unix，版本 3.0
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0x0800, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt16LE(time, 12);
    header.writeUInt16LE(day, 14);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(stat.size, 20);
    header.writeUInt32LE(stat.size, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    header.writeUInt32LE(offset, 42);
    central.push(header, name);
    offset += local.length + name.length + stat.size;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  await put(output, Buffer.concat([directory, end]));
  output.end();
}
