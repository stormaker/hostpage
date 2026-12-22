/** 只读访问壹禾MES 的 hostpages_directory.active_users 视图。 */
import pg from "pg";
import { abort } from "./http.ts";
import type { MesAccount } from "./context.ts";

export const PAGE_SIZE = 25;

/** 解析 libpq 风格的 key=value 连接串。 */
export function parseDsn(dsn: string): pg.ClientConfig {
  if (/^postgres(ql)?:\/\//.test(dsn)) return { connectionString: dsn };
  const values: Record<string, string> = {};
  for (const match of dsn.matchAll(/(\w+)\s*=\s*('(?:[^'\\]|\\.)*'|\S+)/g)) {
    const raw = match[2]!;
    values[match[1]!] = raw.startsWith("'") ? raw.slice(1, -1).replace(/\\(.)/g, "$1") : raw;
  }
  return {
    host: values.host, port: values.port ? Number(values.port) : undefined, database: values.dbname,
    user: values.user, password: values.password,
  };
}

async function query<T extends pg.QueryResultRow>(dsn: string, sql: string, params: unknown[]): Promise<T[]> {
  const client = new pg.Client({ ...parseDsn(dsn), connectionTimeoutMillis: 3000, statement_timeout: 2500 });
  try {
    await client.connect();
    await client.query("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY");
    return (await client.query<T>(sql, params)).rows;
  } catch (error) {
    console.error("MES directory query failed", error);
    abort(503, "暂时无法读取壹禾MES 用户，请稍后重试");
  } finally {
    await client.end().catch(() => undefined);
  }
}

export function mesDirectory(dsn: string) {
  return {
    async search(text: string, offset: number) {
      const rows = await query<MesAccount>(dsn, `
        SELECT id, name, employee_no FROM hostpages_directory.active_users
        WHERE $1 = '' OR strpos(lower(name), lower($1)) > 0 OR strpos(lower(employee_no), lower($1)) > 0
        ORDER BY name, employee_no, id LIMIT $2 OFFSET $3`, [text, PAGE_SIZE + 1, offset]);
      return { rows: rows.slice(0, PAGE_SIZE).map((row) => ({ ...row, id: Number(row.id) })), hasMore: rows.length > PAGE_SIZE };
    },
    async get(id: number) {
      const rows = await query<MesAccount>(dsn,
        "SELECT id, name, employee_no FROM hostpages_directory.active_users WHERE id=$1", [id]);
      return rows[0] ? { ...rows[0], id: Number(rows[0].id) } : null;
    },
  };
}
