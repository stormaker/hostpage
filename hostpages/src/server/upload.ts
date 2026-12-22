/** multipart 上传：流式写入磁盘，同步落盘，限制文件数、总大小和路径。 */
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import busboy from "busboy";
import { MAX_BYTES, MAX_FILES } from "./context.ts";
import { HttpError, abort } from "./http.ts";

export const MAX_CONTENT_LENGTH = 102 * 1024 * 1024;

export interface UploadHandlers {
  /** 根据原始文件名和已收到的表单字段返回存储相对路径；返回 null 表示跳过该文件；不合法时抛出 HttpError。 */
  target(filename: string, fields: Map<string, string>): string[] | null;
  /** 检查每个文件的首个数据块（例如拒绝可执行文件）。 */
  inspect?(filename: string, head: Buffer): void;
}

export interface UploadedFile {
  filename: string;
  parts: string[];
  size: number;
}

export interface UploadResult {
  fields: Map<string, string>;
  files: UploadedFile[];
  total: number;
  /** 被 target 跳过的文件数。 */
  skipped: number;
}

function syncPath(target: string): void {
  const fd = fs.openSync(target, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** 自底向上 fsync 目录树，使新版本在提交数据库前完整落盘。 */
export function syncTree(root: string): void {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) syncTree(path.join(root, entry.name));
  }
  syncPath(root);
}

export function syncDirectory(target: string): void {
  syncPath(target);
}

/**
 * 表单字段须排在文件之前（浏览器 FormData 按 append 顺序发送）。只接收字段名为 files 的文件。
 */
export function receiveUpload(request: Request, root: string, handlers: UploadHandlers): Promise<UploadResult> {
  const type = request.headers.get("content-type") ?? "";
  if (!type.toLowerCase().startsWith("multipart/form-data") || !request.body) abort(422, "请选择要上传的文件");
  if (Number(request.headers.get("content-length") ?? 0) > MAX_CONTENT_LENGTH) abort(413, "上传内容超过 100 MiB");
  let parser: busboy.Busboy;
  try {
    parser = busboy({
      headers: { "content-type": type }, preservePath: true, defParamCharset: "utf8",
      limits: { files: MAX_FILES, fields: 20, parts: MAX_FILES + 20, fieldSize: 1024 * 1024, fieldNameSize: 100 },
    });
  } catch {
    abort(422, "上传内容无法解析");
  }
  const fields = new Map<string, string>();
  const files: UploadedFile[] = [];
  const writers: Promise<void>[] = [];
  let total = 0;
  let skipped = 0;
  let failure: unknown = null;
  const fail = (error: unknown) => {
    failure ??= error instanceof HttpError ? error : new HttpError(422, "上传内容无法解析");
  };

  async function write(filename: string, stream: Readable, parts: string[]): Promise<void> {
    const target = path.join(root, ...parts);
    let handle: fs.promises.FileHandle | null = null;
    let size = 0;
    try {
      await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o750 });
      handle = await fs.promises.open(target, "wx", 0o640);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      fail(new HttpError(422, code && ["EEXIST", "ENOTDIR", "EISDIR"].includes(code) ? "存在重复的文件路径" : "无法保存上传文件"));
    }
    try {
      let head = true;
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        if (failure || !handle) continue; // 继续读取，使解析器能正常结束
        try {
          if (head) handlers.inspect?.(filename, chunk);
        } catch (error) {
          fail(error);
          continue;
        }
        head = false;
        size += chunk.length;
        total += chunk.length;
        if (total > MAX_BYTES) {
          fail(new HttpError(413, "每次上传最多 100 MiB"));
          continue;
        }
        await handle.write(chunk);
      }
      if (handle && !failure) {
        if (head) handlers.inspect?.(filename, Buffer.alloc(0));
        await handle.sync();
        files.push({ filename, parts, size });
      }
    } catch (error) {
      fail(error);
    } finally {
      await handle?.close();
    }
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = async () => {
      if (settled) return;
      settled = true;
      await Promise.allSettled(writers);
      if (failure) reject(failure);
      else resolve({ fields, files, total, skipped });
    };
    parser.on("field", (name, value, info) => {
      if (info.valueTruncated || info.nameTruncated) fail(new HttpError(422, "表单字段过长"));
      else if (!fields.has(name)) fields.set(name, value);
    });
    parser.on("file", (field, stream, info) => {
      if (failure || field !== "files") {
        stream.resume();
        return;
      }
      let parts: string[] | null;
      try {
        parts = handlers.target(info.filename ?? "", fields);
      } catch (error) {
        fail(error);
        stream.resume();
        return;
      }
      if (!parts) {
        skipped += 1;
        stream.resume();
        return;
      }
      writers.push(write(info.filename ?? "", stream, parts));
    });
    for (const event of ["filesLimit", "partsLimit", "fieldsLimit"] as const) {
      parser.on(event, () => fail(new HttpError(422, `一次最多上传 ${MAX_FILES} 个文件`)));
    }
    parser.on("error", (error) => {
      fail(error);
      void finish();
    });
    parser.on("close", () => void finish());
    const source = Readable.fromWeb(request.body as unknown as NodeReadableStream);
    source.on("error", () => {
      fail(new HttpError(422, "上传中断，请重试"));
      parser.destroy();
      void finish();
    });
    source.pipe(parser);
  });
}
