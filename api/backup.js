import { resolveUser, allUsers } from "./_users.js";

// גיבוי שבועי: שומר עותק של הנתונים בכל יום ראשון (שעון ישראל), שומר 8 גיבויים אחרונים — לכל משתמש בנפרד.
// Vercel Cron (ימי ראשון) מגבה את כל המשתמשים. האפליקציה בפתיחה מוודאת גיבוי רק למשתמש שלה.
const KEEP = 8;

function isCron(req) {
  const ua = req.headers["user-agent"] || "";
  if (ua.startsWith("vercel-cron/")) return true;
  const cronSecret = process.env.CRON_SECRET;
  return !!cronSecret && req.headers.authorization === `Bearer ${cronSecret}`;
}

// תאריך (YYYY-MM-DD) של יום ראשון האחרון לפי שעון ישראל
function lastSundayIL() {
  const now = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Jerusalem" }));
  now.setDate(now.getDate() - now.getDay());
  const p = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

export default async function handler(req, res) {
  const url = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  res.setHeader("Cache-Control", "no-store");
  if (!url || !token) return res.status(500).json({ error: "Missing KV credentials" });
  const cron = isCron(req);
  const user = cron ? null : resolveUser(req);
  if (!cron && !user) return res.status(401).json({ error: "Unauthorized" });

  const redis = async (cmd) => {
    const r = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(cmd),
    });
    return (await r.json()).result;
  };

  // יוצר גיבוי למשתמש אם עוד אין גיבוי מיום ראשון האחרון
  const backupUser = async (u) => {
    const sunday = lastSundayIL();
    const list = (await redis(["LRANGE", u.backupKey, 0, 0])) || [];
    if (list[0] && list[0] >= sunday) return { user: u.name, created: false, latest: list[0] };
    let data = await redis(["GET", u.dataKey]);
    if (!data) return { user: u.name, created: false, reason: "no data" };
    if (typeof data !== "string") data = JSON.stringify(data);
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" });
    await redis(["SET", `${u.backupKey}:${today}`, data, "EX", 60 * 60 * 24 * 7 * (KEEP + 2)]);
    await redis(["LPUSH", u.backupKey, today]);
    await redis(["LTRIM", u.backupKey, 0, KEEP - 1]);
    return { user: u.name, created: true, date: today };
  };

  try {
    if (cron) {
      const results = [];
      for (const u of allUsers()) results.push(await backupUser(u));
      return res.status(200).json({ results });
    }
    // רשימת גיבויים
    if (req.method === "GET" && req.query && req.query.list) {
      return res.status(200).json({ backups: (await redis(["LRANGE", user.backupKey, 0, KEEP - 1])) || [] });
    }
    // גיבוי מסוים לשחזור
    if (req.method === "GET" && req.query && req.query.date) {
      const raw = await redis(["GET", `${user.backupKey}:${req.query.date}`]);
      return res.status(200).json({ result: raw ? JSON.parse(raw) : null });
    }
    return res.status(200).json(await backupUser(user));
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
