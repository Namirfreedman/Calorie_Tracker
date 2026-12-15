import { timingSafeEqual, createHash, randomBytes } from "crypto";

// משתמשים: כל קוד פותח נתונים נפרדים.
//  APP_SECRET        → המשתמש הראשי / מנהל (הנתונים המקוריים, בלי שינוי)
//  APP_SECRET_<NAME> → משתמש שהוגדר ב-Vercel (למשל APP_SECRET_WIFE)
//  משתמשים שהמנהל יצר מהאפליקציה → שמורים במסד הנתונים (רק "טביעת אצבע" של הקוד, לא הקוד עצמו)
// אם APP_SECRET לא מוגדר בכלל — גישה פתוחה למשתמש הראשי (כמו בהתחלה).

export const ACTIVITY_KEY = "app_activity"; // hash: user id -> last time the app was opened (ms)
export const USERS_KEY = "app_users"; // hash: sha256(code) -> {id, name, created, blocked}

export async function redis(cmd) {
  const r = await fetch(process.env.KV_REST_API_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.KV_REST_API_TOKEN}` },
    body: JSON.stringify(cmd),
  });
  return (await r.json()).result;
}

function userFor(name, extra = {}) {
  return name
    ? { name, dataKey: `user_health_data:${name}`, backupKey: `user_health_backups:${name}`, ...extra }
    : { name: "main", dataKey: "user_health_data", backupKey: "user_health_backups", isAdmin: true, ...extra };
}

function same(a, b) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export const hashCode = (code) => createHash("sha256").update(code).digest("hex");
export const newCode = () => randomBytes(18).toString("base64url");

function envUsers() {
  return Object.keys(process.env)
    .filter((k) => k.startsWith("APP_SECRET_") && process.env[k])
    .map((k) => ({ env: k, user: userFor(k.slice(11).toLowerCase()) }));
}

export async function dbUsers() {
  const raw = (await redis(["HGETALL", USERS_KEY])) || [];
  const out = [];
  // Upstash מחזיר HGETALL כמערך [field, value, field, value...]
  for (let i = 0; i < raw.length; i += 2) {
    try { out.push({ hash: raw[i], ...JSON.parse(raw[i + 1]) }); } catch (e) {}
  }
  return out;
}

export const REMOVED_KEY = "app_users_removed"; // set: ids of Vercel users that the admin deleted

export async function allUsers() {
  const users = [userFor(null)];
  const db = await dbUsers();
  const removed = (await redis(["SMEMBERS", REMOVED_KEY])) || [];
  const seen = new Set();
  for (const u of db) { seen.add(u.id); if (!u.blocked) users.push(userFor(u.id)); }
  for (const { user } of envUsers()) if (!seen.has(user.name) && !removed.includes(user.name)) users.push(user);
  return users;
}

// מחזיר את המשתמש לפי הקוד שנשלח, או null אם הקוד לא מוכר / חסום / נמחק
export async function resolveUser(req) {
  if (!process.env.APP_SECRET) return userFor(null);
  const provided = req.headers["x-app-key"];
  if (typeof provided !== "string" || !provided) return null;
  if (same(provided, process.env.APP_SECRET)) return userFor(null);
  const raw = await redis(["HGET", USERS_KEY, hashCode(provided)]);
  if (raw) {
    const u = JSON.parse(raw);
    return u.blocked ? null : userFor(u.id);
  }
  for (const { env, user } of envUsers()) {
    if (same(provided, process.env[env])) {
      const removed = await redis(["SISMEMBER", REMOVED_KEY, user.name]);
      return removed ? null : user;
    }
  }
  return null;
}

// מעביר משתמשים שהוגדרו ב-Vercel לרשימה במסד הנתונים, כדי שאפשר יהיה לנהל אותם מהאפליקציה
const DEFAULT_NAMES = { wife: "אשתי ❤️" };
export async function migrateEnvUsers() {
  const db = await dbUsers();
  const removed = (await redis(["SMEMBERS", REMOVED_KEY])) || [];
  for (const { env, user } of envUsers()) {
    if (db.some((u) => u.id === user.name) || removed.includes(user.name)) continue;
    const code = process.env[env];
    const rec = { id: user.name, name: DEFAULT_NAMES[user.name] || user.name, code, created: Date.now(), blocked: false };
    await redis(["HSET", USERS_KEY, hashCode(code), JSON.stringify(rec)]);
  }
}

// === חיבור Claude (MCP) ===
// מפתח נפרד לחיבור: נגזר מהקוד של המשתמש, אבל לא חושף אותו. מאפשר רק להוסיף אוכל ולקרוא סיכום.
export const mcpToken = (code) => createHash("sha256").update("mcp:" + code).digest("hex").slice(0, 40);
export const MCP_PUBLIC_KEY = "mcp_public"; // "1" = פתוח לכל המשתמשים; אחרת רק למנהל
export const inboxKey = (u) => `claude_inbox:${u.name}`;

export async function resolveMcpToken(token) {
  if (typeof token !== "string" || token.length < 20) return null;
  if (process.env.APP_SECRET && same(token, mcpToken(process.env.APP_SECRET))) return userFor(null);
  const db = await dbUsers();
  for (const u of db) {
    if (u.code && !u.blocked && same(token, mcpToken(u.code))) return userFor(u.id);
  }
  // משתמשים שהוגדרו ב-Vercel ועוד לא עברו לרשימה
  const removed = (await redis(["SMEMBERS", REMOVED_KEY])) || [];
  for (const { env, user } of envUsers()) {
    if (db.some((u) => u.id === user.name) || removed.includes(user.name)) continue;
    if (same(token, mcpToken(process.env[env]))) return user;
  }
  return null;
}
