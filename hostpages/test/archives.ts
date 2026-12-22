/** 测试用压缩包生成器：可构造任意文件名（含恶意路径、GBK 编码）的 zip，以及“仅存储”的 RAR 4 包。 */
import { crc32, deflateRawSync } from "node:zlib";

export interface ZipEntry {
  /** 文件名原始字节或字符串（字符串按 UTF-8 编码并设置 UTF-8 标志）。 */
  name: string | Uint8Array;
  data?: string | Uint8Array;
  utf8Flag?: boolean;
  encrypted?: boolean;
  symlink?: boolean;
  /** 使用 deflate 压缩（用于构造高压缩比的大内容）。 */
  deflate?: boolean;
}

const bytes = (value: string | Uint8Array | undefined) => (typeof value === "string" ? Buffer.from(value) : Buffer.from(value ?? []));

export function makeZip(entries: ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = bytes(entry.name);
    const raw = bytes(entry.data);
    const packed = entry.deflate ? deflateRawSync(raw) : raw;
    // 传统 ZipCrypto：每个加密条目前有 12 字节加密头，计入压缩后大小。
    const data = entry.encrypted ? Buffer.concat([Buffer.alloc(12, 0x5a), packed]) : packed;
    const method = entry.deflate ? 8 : 0;
    const flags = (entry.utf8Flag ?? typeof entry.name === "string" ? 0x0800 : 0) | (entry.encrypted ? 0x0001 : 0);
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(0x031e, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(flags, 8);
    header.writeUInt16LE(method, 10);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(data.length, 20);
    header.writeUInt32LE(raw.length, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE(((entry.symlink ? 0o120777 : 0o100644) << 16) >>> 0, 38);
    header.writeUInt32LE(offset, 42);
    central.push(header, name);
    offset += 30 + name.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

function rarBlock(type: number, flags: number, body: Buffer, extra = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(5);
  head.writeUInt8(type, 0);
  head.writeUInt16LE(flags, 1);
  head.writeUInt16LE(7 + body.length, 3);
  const crc = crc32(Buffer.concat([head, body])) & 0xffff;
  const prefix = Buffer.alloc(2);
  prefix.writeUInt16LE(crc, 0);
  return Buffer.concat([prefix, head, body, extra]);
}

/** RAR 4.x，方法 0x30（存储），ASCII 文件名，以 / 分隔目录。 */
export function makeRar(entries: { name: string; data: string | Uint8Array }[]): Buffer {
  const blocks = [Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]), rarBlock(0x73, 0, Buffer.alloc(6))];
  for (const entry of entries) {
    const name = Buffer.from(entry.name.replace(/\//g, "\\"), "latin1");
    const data = bytes(entry.data);
    const body = Buffer.alloc(25);
    body.writeUInt32LE(data.length, 0); // PACK_SIZE
    body.writeUInt32LE(data.length, 4); // UNP_SIZE
    body.writeUInt8(2, 8); // HOST_OS: Windows
    body.writeUInt32LE(crc32(data), 9);
    body.writeUInt32LE(0x5b8a0000, 13); // FTIME（DOS 时间）
    body.writeUInt8(20, 17); // UNP_VER
    body.writeUInt8(0x30, 18); // METHOD: store
    body.writeUInt16LE(name.length, 19);
    body.writeUInt32LE(0x20, 21); // ATTR: archive
    blocks.push(rarBlock(0x74, 0x8000, Buffer.concat([body, name]), data));
  }
  blocks.push(rarBlock(0x7b, 0x4000, Buffer.alloc(0)));
  return Buffer.concat(blocks);
}
