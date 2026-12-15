import { resolveUser, redis, inboxKey, MCP_PUBLIC_KEY } from "./_users.js";

// "תיבת דואר" של מאכלים ש-Claude הוסיף. האפליקציה מושכת אותם, מוסיפה לתפריט, ומאשרת.
export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!process.env.KV_REST_API_URL || !process.env.KV_REST_API_TOKEN) {
    return res.status(500).json({ error: "Missing KV credentials" });
  }
  try {
    const user = await resolveUser(req);
    if (!user) return res.status(401).json({ error: "Unauthorized" });
    const key = inboxKey(user);

    if (req.method === "GET") {
      const raw = (await redis(["HGETALL", key])) || [];
      const items = [];
      for (let i = 0; i < raw.length; i += 2) { try { items.push(JSON.parse(raw[i + 1])); } catch (e) {} }
      items.sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0));
      const claudeEnabled = user.isAdmin || (await redis(["GET", MCP_PUBLIC_KEY])) === "1";
      const claudePublic = (await redis(["GET", MCP_PUBLIC_KEY])) === "1";
      return res.status(200).json({ items, claudeEnabled, claudePublic });
    }
    if (req.method === "POST") {
      const ids = (req.body && Array.isArray(req.body.ack)) ? req.body.ack.filter((x) => typeof x === "string") : [];
      for (const id of ids) await redis(["HDEL", key, id]);
      return res.status(200).json({ ok: true });
    }
    return res.status(405).json({ error: "Method not allowed" });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
