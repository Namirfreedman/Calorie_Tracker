import { resolveUser, dbUsers, migrateEnvUsers, redis, USERS_KEY, REMOVED_KEY, ACTIVITY_KEY, MCP_PUBLIC_KEY, hashCode, newCode } from "./_users.js";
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

    await migrateEnvUsers();
    const list = async () => {
      const raw = (await redis(["HGETALL", ACTIVITY_KEY])) || [];
      const seen = {};
      for (let i = 0; i < raw.length; i += 2) seen[raw[i]] = Number(raw[i + 1]) || null;
      return {
        users: (await dbUsers())
          .map(({ id, name, code, created, blocked }) => ({ id, name, code: code || null, created, blocked: !!blocked, lastSeen: seen[id] || null }))
          .sort((a, b) => (a.created || 0) - (b.created || 0)),
      };
    };

    if (req.method === "GET") return res.status(200).json(await list());
    if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

    const { action, id, name } = req.body || {};
    const cleanName = String(name || "").trim().slice(0, 40);

    if (action === "claude_public") {
      // שחרור / עצירה של חיבור Claude לכל המשתמשים
      if (req.body.on) await redis(["SET", MCP_PUBLIC_KEY, "1"]);
      else await redis(["DEL", MCP_PUBLIC_KEY]);
      return res.status(200).json({ claudePublic: !!req.body.on });
    }

    if (action === "create") {
      if (!cleanName) return res.status(400).json({ error: "Missing name" });
      const code = newCode();
      const rec = { id: "u_" + randomBytes(5).toString("hex"), name: cleanName, code, created: Date.now(), blocked: false };
      await redis(["HSET", USERS_KEY, hashCode(code), JSON.stringify(rec)]);
      return res.status(200).json({ ...(await list()), createdId: rec.id });
    }

    const u = (await dbUsers()).find((x) => x.id === id);
    if (!u) return res.status(404).json({ error: "User not found" });
    const { hash, ...rec } = u;

    if (action === "stats") {
      // רק אם הוא משתמש — לא מה אכל: ימים פעילים ומספר רשומות ב-7 הימים האחרונים
      let data = await redis(["GET", `user_health_data:${rec.id}`]);
      if (typeof data === "string") { try { data = JSON.parse(data); } catch (e) { data = null; } }
      const days = [];
      for (let i = 0; i < 7; i++) {
        const d = new Date(Date.now() - i * 86400000);
        days.push(d.toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" }));
      }
      const items = ((data && (data.archiveLogs || data.logs)) || []).filter((l) => days.includes(l.date) && l.type !== "workout" && !(l.name || "").includes("קיזוז אימון"));
      const activeDays = new Set(items.map((l) => l.date)).size;
      const lastSeen = Number(await redis(["HGET", ACTIVITY_KEY, rec.id])) || null;
      return res.status(200).json({ stats: { activeDays, entries: items.length, lastSeen } });
    }

    if (action === "rename") {
      if (!cleanName) return res.status(400).json({ error: "Missing name" });
      rec.name = cleanName;
      await redis(["HSET", USERS_KEY, hash, JSON.stringify(rec)]);
    } else if (action === "block" || action === "unblock") {
      rec.blocked = action === "block";
      await redis(["HSET", USERS_KEY, hash, JSON.stringify(rec)]);
    } else if (action === "reset") {
      // קוד חדש לאותו משתמש — הנתונים שלו נשארים, הקוד הישן מפסיק לעבוד
      rec.code = newCode();
      await redis(["HDEL", USERS_KEY, hash]);
      await redis(["HSET", USERS_KEY, hashCode(rec.code), JSON.stringify(rec)]);
      await redis(["SADD", REMOVED_KEY, rec.id]); // אם הוגדר גם ב-Vercel — הקוד הישן משם כבר לא יעבוד
    } else if (action === "delete") {
      // מחיקה מלאה: המשתמש, הנתונים שלו והגיבויים שלו
      const dataKey = `user_health_data:${rec.id}`, backupKey = `user_health_backups:${rec.id}`;
      const dates = (await redis(["LRANGE", backupKey, 0, -1])) || [];
      for (const d of dates) await redis(["DEL", `${backupKey}:${d}`]);
      await redis(["DEL", dataKey]);
      await redis(["DEL", backupKey]);
      await redis(["DEL", `${backupKey}:meta`]);
      await redis(["HDEL", USERS_KEY, hash]);
      await redis(["HDEL", ACTIVITY_KEY, rec.id]);
      await redis(["SADD", REMOVED_KEY, rec.id]);
    } else {
      return res.status(400).json({ error: "Unknown action" });
    }
    return res.status(200).json(await list());
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
