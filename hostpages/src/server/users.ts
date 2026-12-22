/** 会话接口和用户管理。 */
import type { Hono } from "hono";
import { audit, csrfToken, requireUser, sessionUser, userView, type User } from "./auth.ts";
import { SESSION_SECONDS, type AppEnv, type Services } from "./context.ts";
import { abort, isSafeInt, jsonFields, textField } from "./http.ts";
import { PAGE_SIZE } from "./mesDirectory.ts";

export function registerUsers(app: Hono<AppEnv>, services: Services): void {
  const { db } = services;

  app.on(["GET", "DELETE"], "/link/_api/session", (c) => {
    const session = c.get("session");
    if (c.req.method === "DELETE") {
      const sid = session.data.sid;
      if (sid) {
        db.write(() => {
          db.run("DELETE FROM revoked_sessions WHERE expires < unixepoch()");
          db.run("INSERT OR REPLACE INTO revoked_sessions VALUES (?, unixepoch()+?)", sid, SESSION_SECONDS);
        });
      }
      session.clear();
    }
    const user = sessionUser(c, services);
    return c.json({ user: user ? userView(user) : null, csrf: csrfToken(session) });
  });

  app.get("/link/_api/users/mes-directory", async (c) => {
    requireUser(c, services, { admin: true });
    const query = (c.req.query("q") ?? "").trim();
    const rawOffset = c.req.query("offset");
    const offset = rawOffset === undefined || rawOffset === "" ? 0 : /^-?\d+$/.test(rawOffset) ? Number(rawOffset) : 0;
    if ([...query].length > 60 || offset < 0 || offset > 10000 || offset % PAGE_SIZE) abort(422, "用户搜索条件无效");
    const { rows, hasMore } = await services.mes.search(query, offset);
    const granted = new Set(db.all<{ mes_id: number }>("SELECT mes_id FROM users").map((row) => row.mes_id));
    return c.json({
      users: rows.map((row) => ({ mes_id: row.id, name: row.name, employee_no: row.employee_no, granted: granted.has(row.id) })),
      next_offset: hasMore ? offset + PAGE_SIZE : null,
      prev_offset: offset ? offset - PAGE_SIZE : null,
    });
  });

  app.get("/link/_api/users", (c) => {
    requireUser(c, services, { admin: true });
    return c.json({ users: db.all<User>("SELECT * FROM users ORDER BY login,id").map(userView) });
  });

  app.post("/link/_api/users", async (c) => {
    requireUser(c, services, { admin: true });
    const body = await jsonFields(c.req.raw);
    const mesId = body.mes_id;
    if (!isSafeInt(mesId)) abort(422, "请输入有效的 MES 用户 ID");
    const account = await services.mes.get(mesId);
    if (!account) abort(422, "该壹禾MES 用户不存在或已停用，请重新选择");
    const defaultLabel = [...`${account.name} · ${account.employee_no}`].slice(0, 100).join("");
    const login = textField(body.login || defaultLabel, 100, "备注名称");
    const role = body.role ?? "publisher";
    const publish = body.can_publish ?? true;
    if ((role !== "admin" && role !== "publisher") || typeof publish !== "boolean") abort(422, "用户角色或权限设置有误");
    const uid = db.write(() => {
      requireUser(c, services, { admin: true });
      if (db.get("SELECT 1 FROM users WHERE mes_id=?", mesId)) abort(409, "该 MES 账号已添加");
      const uid = db.run("INSERT INTO users(mes_id,login,role,state,can_publish) VALUES(?,?,?,'active',?)",
        mesId, login, role, Number(publish)).lastId;
      audit(db, c.get("session"), "create_user", uid);
      return uid;
    });
    return c.json({ user: userView(db.get<User>("SELECT * FROM users WHERE id=?", uid)!) }, 201);
  });

  app.patch("/link/_api/users/:uid{[0-9]+}", async (c) => {
    const uid = Number(c.req.param("uid"));
    const body = await jsonFields(c.req.raw);
    try {
      db.write(() => {
        requireUser(c, services, { admin: true });
        const old = db.get<User>("SELECT * FROM users WHERE id=?", uid);
        if (!old) abort(404, "用户不存在");
        const role = body.role ?? old.role;
        const state = body.state ?? old.state;
        const publish = body.can_publish ?? Boolean(old.can_publish);
        if ((role !== "admin" && role !== "publisher") || (state !== "active" && state !== "disabled")
          || typeof publish !== "boolean") {
          abort(422, "用户角色、状态或权限设置有误");
        }
        db.run("UPDATE users SET role=?,state=?,can_publish=?,session_epoch=session_epoch+? WHERE id=?",
          role, state, Number(publish), Number(state !== old.state), uid);
        audit(db, c.get("session"), "update_user", uid);
      });
    } catch (error) {
      if (error instanceof Error && !("status" in error) && error.message.includes("last admin")) {
        abort(409, "至少需要保留一位启用的管理员");
      }
      throw error;
    }
    return c.json({ user: userView(db.get<User>("SELECT * FROM users WHERE id=?", uid)!) });
  });
}
