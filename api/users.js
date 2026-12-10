import { resolveUser, dbUsers, listEnvUsers, redis, USERS_KEY, hashCode, newCode } from "./_users.js";
import { randomBytes } from "crypto";

// ניהול משתמשים — רק למשתמש הראשי (המנהל)
export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!process.env.KV_REST_API_URL || !process.env.KV_REST_API_TOKEN) {
    return res.status(500).json({ error: "Missing KV credentials" });
  }
  try {
    const me = await resolveUser(req);
    if (!me) return res.status(401).json({ error: "Unauthorized" });
    if (!me.isAdmin || !process.env.APP_SECRET) return res.status(403).json({ error: "Admin only" });

    const list = async () => ({
      users: [
        ...listEnvUsers(),
        ...(await dbUsers()).map(({ id, name, created, blocked }) => ({ id, name, created, blocked: !!blocked, source: "app" })),
      ],
    });

    if (req.method === "GET") return res.status(200).json(await list());
    if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

    const { action, id, name } = req.body || {};
    const findById = async () => (await dbUsers()).find((u) => u.id === id);

    if (action === "create") {
      const clean = String(name || "").trim().slice(0, 40);
      if (!clean) return res.status(400).json({ error: "Missing name" });
      const code = newCode();
      const rec = { id: "u_" + randomBytes(5).toString("hex"), name: clean, created: Date.now(), blocked: false };
      await redis(["HSET", USERS_KEY, hashCode(code), JSON.stringify(rec)]);
      return res.status(200).json({ code, user: rec });
    }

    const u = await findById();
    if (!u) return res.status(404).json({ error: "User not found" });
    const { hash, ...rec } = u;

    if (action === "block" || action === "unblock") {
      rec.blocked = action === "block";
      await redis(["HSET", USERS_KEY, hash, JSON.stringify(rec)]);
      return res.status(200).json(await list());
    }
    if (action === "reset") {
      // קוד חדש לאותו משתמש — הנתונים שלו נשארים, הקוד הישן מפסיק לעבוד
      const code = newCode();
      await redis(["HDEL", USERS_KEY, hash]);
      await redis(["HSET", USERS_KEY, hashCode(code), JSON.stringify(rec)]);
      return res.status(200).json({ code, user: rec });
    }
    return res.status(400).json({ error: "Unknown action" });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
