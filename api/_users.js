import { timingSafeEqual } from "crypto";

// משתמשים: כל מפתח פותח נתונים נפרדים.
//  APP_SECRET        → המשתמש הראשי (הנתונים המקוריים, בלי שינוי)
//  APP_SECRET_<NAME> → משתמש נוסף, למשל APP_SECRET_WIFE → נתונים נפרדים בשם "wife"
// אם APP_SECRET לא מוגדר בכלל — גישה פתוחה למשתמש הראשי (כמו בהתחלה).

function userFor(name) {
  return name
    ? { name, dataKey: `user_health_data:${name}`, backupKey: `user_health_backups:${name}` }
    : { name: "main", dataKey: "user_health_data", backupKey: "user_health_backups" };
}

function same(a, b) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function allUsers() {
  const users = [userFor(null)];
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("APP_SECRET_") && process.env[k]) users.push(userFor(k.slice(11).toLowerCase()));
  }
  return users;
}

// מחזיר את המשתמש לפי המפתח שנשלח, או null אם המפתח לא מוכר
export function resolveUser(req) {
  if (!process.env.APP_SECRET) return userFor(null);
  const provided = req.headers["x-app-key"];
  if (typeof provided !== "string" || !provided) return null;
  if (same(provided, process.env.APP_SECRET)) return userFor(null);
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("APP_SECRET_") && process.env[k] && same(provided, process.env[k])) {
      return userFor(k.slice(11).toLowerCase());
    }
  }
  return null;
}
