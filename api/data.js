import { resolveUser, redis, ACTIVITY_KEY } from "./_users.js";

export default async function handler(req, res) {
  const url = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;

  res.setHeader("Cache-Control", "no-store");

  if (!url || !token) {
    return res.status(500).json({ error: "Missing KV credentials" });
  }

  const user = await resolveUser(req);
  if (!user) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  // שמירת נתונים בענן
  if (req.method === "POST") {
    try {
      const body = req.body;
      const resp = await fetch(`${url}/set/${encodeURIComponent(user.dataKey)}`, {
        headers: { Authorization: `Bearer ${token}` },
        method: "POST",
        body: JSON.stringify(body),
      });
      const data = await resp.json();
      return res.status(200).json({ success: true, data });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // משיכת נתונים מהענן (= פתיחת האפליקציה) — רושמים מתי המשתמש נכנס לאחרונה
  if (req.method === "GET") {
    try {
      if (!user.isAdmin) await redis(["HSET", ACTIVITY_KEY, user.name, String(Date.now())]).catch(() => {});
      const resp = await fetch(`${url}/get/${encodeURIComponent(user.dataKey)}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await resp.json();
      let result = null;
      if (data && data.result) {
        result = typeof data.result === "string" ? JSON.parse(data.result) : data.result;
      }
      return res.status(200).json({ result });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  return res.status(405).json({ error: "Method not allowed" });
}
