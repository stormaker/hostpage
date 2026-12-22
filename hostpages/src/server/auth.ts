/** 本地账号、会话校验、权限和审计。 */
import { randomBytes } from "node:crypto";
import type { Database } from "./db.ts";
import { abort, now } from "./http.ts";
import { SESSION_SECONDS, type Ctx, type MesIdentity, type Services } from "./context.ts";
import type { Identity, Session } from "./session.ts";

export interface User {
  id: number;
  mes_id: number;
  login: string;
  role: "admin" | "publisher";
  state: "active" | "disabled";
  can_publish: number;
  session_epoch: number;
}

export function token(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function userView(row: User) {
  return {
    id: row.id, mes_id: row.mes_id, login: row.login, role: row.role, state: row.state,
    can_publish: Boolean(row.can_publish),
  };
}

export function currentUser(db: Database, identity: Identity): User | null {
  if ((identity.expires ?? 0) <= Date.now() / 1000) return null;
  const sid = identity.sid;
  if (!sid || db.get("SELECT 1 FROM revoked_sessions WHERE sid=?", sid)) return null;
  if (typeof identity.uid !== "number") return null;
  const row = db.get<User>("SELECT * FROM users WHERE id=? AND state='active'", identity.uid);
  return row && row.session_epoch === identity.epoch ? row : null;
}

export function sessionUser(c: Ctx, services: Services): User | null {
  return currentUser(services.db, c.get("session").data);
}

export function requireUser(c: Ctx, services: Services, options: { admin?: boolean; publish?: boolean } = {}): User {
  const user = sessionUser(c, services);
  if (!user) abort(401, "请先通过壹禾MES 登录");
  if (options.admin && user.role !== "admin") abort(403, "需要管理员权限");
  if (options.publish && !user.can_publish) abort(403, "账号没有发布权限");
  return user;
}

export function audit(db: Database, session: Session, action: string, objectId: number | null, actorId?: number): void {
  db.run("INSERT INTO audit(actor_id,action,object_id) VALUES(?,?,?)",
    actorId ?? session.data.uid ?? null, action, objectId);
}

export function csrfToken(session: Session): string {
  if (!session.data.csrf) session.update({ csrf: token() });
  return session.data.csrf!;
}

/** MES 身份通过后建立本地会话。首个有效 MES 管理员自动成为 HostPages 管理员。 */
export function localLogin(session: Session, db: Database, mes: MesIdentity): boolean {
  const row = db.write(() => {
    let row = db.get<User>("SELECT * FROM users WHERE mes_id=?", mes.id);
    if (!row && mes.role.toLowerCase() === "admin" && !db.get("SELECT 1 FROM users WHERE role='admin' LIMIT 1")) {
      const label = mes.name || mes.employeeNo || String(mes.id);
      const userId = db.run("INSERT INTO users(mes_id,login,role,state,can_publish) VALUES(?,?,'admin','active',1)",
        mes.id, label).lastId;
      audit(db, session, "bootstrap_admin", userId, userId);
      row = db.get<User>("SELECT * FROM users WHERE id=?", userId);
    }
    if (!row || row.state !== "active") return null;
    audit(db, session, "login", row.id, row.id);
    return row;
  });
  if (!row) return false;
  session.clear();
  session.update({
    permanent: true, expires: now() + SESSION_SECONDS, sid: token(), uid: row.id, epoch: row.session_epoch,
  });
  return true;
}
