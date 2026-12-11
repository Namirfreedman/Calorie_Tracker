import { resolveUser, allUsers, redis } from "./_users.js";

// גיבוי יומי: עותק אחד ליום (שעון ישראל), שומר 14 ימים אחרונים — לכל משתמש בנפרד.
// Vercel Cron (כל לילה) מגבה את כל המשתמשים. האפליקציה בפתיחה מוודאת גיבוי רק למשתמש שלה.
const KEEP = 14;
const todayIL = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" });

function isCron(req) {
  const ua = req.headers["user-agent"] || "";
  if (ua.startsWith("vercel-cron/")) return true;
  const cronSecret = process.env.CRON_SECRET;
  return !!cronSecret && req.headers.authorization === `Bearer ${cronSecret}`;
}

export default async function handler(req, res) {
  const url = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  res.setHeader("Cache-Control", "no-store");
  if (!url || !token) return res.status(500).json({ error: "Missing KV credentials" });
  const cron = isCron(req);
  const user = cron ? null : await resolveUser(req);
  if (!cron && !user) return res.status(401).json({ error: "Unauthorized" });


  // יוצר גיבוי למשתמש אם עוד אין גיבוי מהיום
  const backupUser = async (u) => {
    const today = todayIL();
    const list = (await redis(["LRANGE", u.backupKey, 0, -1])) || [];
    if (list[0] === today) return { user: u.name, created: false, latest: today };
    let data = await redis(["GET", u.dataKey]);
    if (!data) return { user: u.name, created: false, reason: "no data" };
    if (typeof data !== "string") data = JSON.stringify(data);
    let meta = {};
    try {
      const d = JSON.parse(data);
      meta = { presets: (d.presets || []).length, entries: (d.archiveLogs || d.logs || []).length };
    } catch (e) {}
    await redis(["SET", `${u.backupKey}:${today}`, data, "EX", 60 * 60 * 24 * (KEEP + 2)]);
    await redis(["HSET", `${u.backupKey}:meta`, today, JSON.stringify(meta)]);
    await redis(["LPUSH", u.backupKey, today]);
    await redis(["LTRIM", u.backupKey, 0, KEEP - 1]);
    for (const old of list.slice(KEEP - 1)) await redis(["HDEL", `${u.backupKey}:meta`, old]);
    return { user: u.name, created: true, date: today };
  };

  try {
    if (cron) {
      const results = [];
      for (const u of await allUsers()) results.push(await backupUser(u));
      return res.status(200).json({ results });
    }
    // רשימת גיבויים
    if (req.method === "GET" && req.query && req.query.list) {
      const dates = (await redis(["LRANGE", user.backupKey, 0, KEEP - 1])) || [];
      const rawMeta = (await redis(["HGETALL", `${user.backupKey}:meta`])) || [];
      const meta = {};
      for (let i = 0; i < rawMeta.length; i += 2) { try { meta[rawMeta[i]] = JSON.parse(rawMeta[i + 1]); } catch (e) {} }
      return res.status(200).json({ backups: dates, items: dates.map((d) => ({ date: d, ...(meta[d] || {}) })) });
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
