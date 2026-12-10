import { timingSafeEqual, createHash, randomBytes } from "crypto";

// משתמשים: כל קוד פותח נתונים נפרדים.
//  APP_SECRET        → המשתמש הראשי / מנהל (הנתונים המקוריים, בלי שינוי)
//  APP_SECRET_<NAME> → משתמש שהוגדר ב-Vercel (למשל APP_SECRET_WIFE)
//  משתמשים שהמנהל יצר מהאפליקציה → שמורים במסד הנתונים (רק "טביעת אצבע" של הקוד, לא הקוד עצמו)
// אם APP_SECRET לא מוגדר בכלל — גישה פתוחה למשתמש הראשי (כמו בהתחלה).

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

export async function allUsers() {
  const users = [userFor(null), ...envUsers().map((u) => u.user)];
  for (const u of await dbUsers()) if (!u.blocked) users.push(userFor(u.id));
  return users;
}

// מחזיר את המשתמש לפי הקוד שנשלח, או null אם הקוד לא מוכר / חסום
export async function resolveUser(req) {
  if (!process.env.APP_SECRET) return userFor(null);
  const provided = req.headers["x-app-key"];
  if (typeof provided !== "string" || !provided) return null;
  if (same(provided, process.env.APP_SECRET)) return userFor(null);
  for (const { env, user } of envUsers()) {
    if (same(provided, process.env[env])) return user;
  }
  const raw = await redis(["HGET", USERS_KEY, hashCode(provided)]);
  if (!raw) return null;
  const u = JSON.parse(raw);
  return u.blocked ? null : userFor(u.id);
}

export function listEnvUsers() {
  return envUsers().map(({ env, user }) => ({ id: user.name, name: env.slice(11).toLowerCase(), source: "vercel" }));
}
