import fs from "fs";
import path from "path";
import { randomBytes } from "crypto";
import { resolveMcpToken, redis, inboxKey } from "./_users.js";

// מחבר Claude (MCP, Streamable HTTP, תשובות JSON). כתובת: /api/mcp?key=<מפתח חיבור>
// כלים: הוספת מאכל לתפריט של היום, סיכום היום, חיפוש במאגר. בלי מחיקה ובלי עריכה.

const DAY_START_HOUR = 2;   // כמו באפליקציה: היום מתחלף ב-02:00
const SPARE_DAYS = 3;
const TZ = "Asia/Jerusalem";
const dateStr = (ms) => new Date(ms).toLocaleDateString("en-CA", { timeZone: TZ });
const todayStr = () => dateStr(Date.now() - DAY_START_HOUR * 3600000);
const daysBetween = (a, b) => Math.round((new Date(b + "T00:00:00Z") - new Date(a + "T00:00:00Z")) / 86400000);
const isWorkout = (l) => l && (l.type === "workout" || (l.name || "").includes("קיזוז אימון"));

let BASE_FOODS = null;
function baseFoods() {
  if (BASE_FOODS) return BASE_FOODS;
  try {
    const src = fs.readFileSync(path.join(process.cwd(), "base-food.js"), "utf8");
    BASE_FOODS = new Function(src + "\nreturn BASE_FOODS;")();
  } catch (e) { BASE_FOODS = []; }
  return BASE_FOODS;
}

async function loadData(user) {
  let d = await redis(["GET", user.dataKey]);
  if (typeof d === "string") { try { d = JSON.parse(d); } catch (e) { d = null; } }
  return d || {};
}
async function loadInbox(user) {
  const raw = (await redis(["HGETALL", inboxKey(user)])) || [];
  const out = [];
  for (let i = 0; i < raw.length; i += 2) { try { out.push(JSON.parse(raw[i + 1])); } catch (e) {} }
  return out;
}

// אותו חישוב ספייר כמו באפליקציה: יעד לפי היום, וימים שלפני איפוס לא נספרים
function targetFor(d, date) {
  const hist = Array.isArray(d.targetHistory) ? d.targetHistory : [];
  let cal = null;
  for (const h of hist) if (h.from <= date) cal = h.cal;
  if (cal === null && hist.length) cal = hist[0].cal;
  return cal === null ? (Number(d.targetCal) || 1800) : cal;
}
function spareOf(entriesSrc, d, today) {
  const byDay = {};
  for (const l of entriesSrc) {
    const d = l.date; if (!d || d >= today) continue;
    if (daysBetween(d, today) > 30) continue;
    byDay[d] = byDay[d] || { eaten: 0, burned: 0, food: false };
    if (isWorkout(l)) byDay[d].burned += Math.abs(l.cal || 0);
    else { byDay[d].eaten += l.cal || 0; byDay[d].food = true; }
  }
  const entries = [];
  for (const date of Object.keys(byDay).sort()) {
    const t = byDay[date]; if (!t.food) continue;
    if (d.spareResetDate && date < d.spareResetDate) continue;
    let bal = targetFor(d, date) - t.eaten + t.burned;
    for (const e of entries) {
      if (bal === 0) break;
      const age = daysBetween(e.date, date);
      if (age < 1 || age > SPARE_DAYS || e.rem === 0 || Math.sign(e.rem) === Math.sign(bal)) continue;
      const x = Math.min(Math.abs(e.rem), Math.abs(bal));
      e.rem -= Math.sign(e.rem) * x; bal -= Math.sign(bal) * x;
    }
    entries.push({ date, rem: bal });
  }
  return entries.filter((e) => { const a = daysBetween(e.date, today); return a >= 1 && a <= SPARE_DAYS; })
    .reduce((s, e) => s + e.rem, 0);
}

const TOOLS = [
  {
    name: "add_food",
    description: "Add a food the user ate TODAY to their Macro Tracker (Hebrew app). Use when the user says they ate something. " +
      "If the user did not give calories/protein, estimate them (search_foods can help). Write the name in the user's language, " +
      "include the amount in the name if known (e.g. 'חומוס (150ג)'). Call once per food item. Cannot edit or delete.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Food name, e.g. 'פיתה עם חומוס'" },
        calories: { type: "number", description: "Total calories (kcal) for the amount eaten" },
        protein: { type: "number", description: "Total protein in grams for the amount eaten" },
      },
      required: ["name", "calories", "protein"],
    },
  },
  {
    name: "get_today",
    description: "Get today's status in the user's Macro Tracker: daily targets, what was eaten today, and how many calories and grams of protein remain (including the 3-day spare balance and extra workouts).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "search_foods",
    description: "Search the user's saved foods and the built-in food database (values per 100g, some with typical unit weight). Use to get accurate calories/protein before add_food.",
    inputSchema: { type: "object", properties: { query: { type: "string", description: "Part of a food name, e.g. 'טופו'" } }, required: ["query"] },
  },
];

const text = (t) => ({ content: [{ type: "text", text: t }] });

async function callTool(user, name, args) {
  args = args || {};
  if (name === "add_food") {
    const foodName = String(args.name || "").trim().slice(0, 80);
    const cal = Math.round(Number(args.calories));
    const pro = Math.round(Number(args.protein) * 10) / 10;
    if (!foodName || !isFinite(cal) || !isFinite(pro) || cal < 0 || cal > 5000 || pro < 0 || pro > 400) {
      return { ...text("Invalid values: need a name, calories 0-5000 and protein 0-400."), isError: true };
    }
    const entry = { id: "c_" + Date.now() + "_" + randomBytes(3).toString("hex"), name: foodName, cal, pro, date: todayStr(), addedAt: Date.now() };
    await redis(["HSET", inboxKey(user), entry.id, JSON.stringify(entry)]);
    return text(`Added "${foodName}" (${cal} kcal, ${pro}g protein) to today's menu. It will appear in the app the next time it is opened.`);
  }
  if (name === "get_today") {
    const d = await loadData(user);
    const today = todayStr();
    const targetCal = Number(d.targetCal) || 1800, targetPro = Number(d.targetPro) || 140;
    const source = (d.archiveLogs && d.archiveLogs.length ? d.archiveLogs : d.logs) || [];
    const known = new Set(source.map((l) => l.id));
    const pending = (await loadInbox(user)).filter((e) => !known.has(e.id));
    const todays = [...source, ...pending].filter((l) => l.date === today);
    let eaten = 0, protein = 0, burned = 0;
    for (const l of todays) { if (isWorkout(l)) burned += Math.abs(l.cal || 0); else { eaten += l.cal || 0; protein += l.pro || 0; } }
    const spare = spareOf(source, d, today);
    const budget = targetCal + spare + burned;
    protein = Math.round(protein * 10) / 10;
    return text(JSON.stringify({
      date: today, target_calories: targetCal, target_protein_g: targetPro,
      spare_from_previous_days: spare, extra_workout_today: burned, calorie_budget_today: budget,
      eaten_calories: eaten, eaten_protein_g: protein,
      remaining_calories: budget - eaten, remaining_protein_g: Math.round((targetPro - protein) * 10) / 10,
      foods_today: todays.filter((l) => !isWorkout(l)).map((l) => `${l.name} (${l.cal} kcal, ${l.pro}g)`),
    }, null, 1));
  }
  if (name === "search_foods") {
    const q = String(args.query || "").trim();
    if (!q) return { ...text("Empty query"), isError: true };
    const d = await loadData(user);
    const mine = (d.presets || []).filter((p) => (p.name || "").includes(q)).slice(0, 15).map((p) => ({
      name: p.name, source: "my foods",
      values: p.portionMode === "per100g" ? `per 100g: ${p.cal} kcal, ${p.pro}g protein`
        : p.portionMode === "customUnit" ? `per unit (~${p.unitWeight}g): ${p.cal} kcal, ${p.pro}g protein`
        : `fixed portion: ${p.cal} kcal, ${p.pro}g protein`,
    }));
    const base = baseFoods().filter((b) => (b.name || "").includes(q)).slice(0, 15).map((b) => ({
      name: b.name, source: "built-in database",
      values: `per 100g: ${b.cal} kcal, ${b.pro}g protein` + (b.unitWeight ? `; 1 ${b.unitName || "unit"} ≈ ${b.unitWeight}g` : ""),
    }));
    const all = [...mine, ...base];
    return text(all.length ? JSON.stringify(all, null, 1) : `No match for "${q}". Estimate values from general knowledge.`);
  }
  return { ...text("Unknown tool: " + name), isError: true };
}

async function handleRpc(user, msg) {
  const { id, method, params } = msg || {};
  const isNotification = id === undefined || id === null;
  const ok = (result) => ({ jsonrpc: "2.0", id, result });
  const err = (code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
  try {
    if (method === "initialize") {
      return ok({
        protocolVersion: (params && params.protocolVersion) || "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "macro-tracker", version: "1.0.0" },
        instructions: "Macro Tracker: a Hebrew calorie & protein tracker. When the user tells you what they ate, add it with add_food (one call per item, estimate values if needed). Use get_today to answer how much is left today.",
      });
    }
    if (isNotification) return null; // notifications/initialized וכו'
    if (method === "ping") return ok({});
    if (method === "tools/list") return ok({ tools: TOOLS });
    if (method === "tools/call") return ok(await callTool(user, params && params.name, params && params.arguments));
    return err(-32601, "Method not found");
  } catch (e) {
    return isNotification ? null : err(-32603, e.message);
  }
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "GET" || req.method === "DELETE") { res.setHeader("Allow", "POST"); return res.status(405).end(); }
  if (req.method !== "POST") return res.status(405).end();
  if (!process.env.KV_REST_API_URL || !process.env.KV_REST_API_TOKEN) return res.status(500).json({ error: "Missing KV credentials" });

  const user = await resolveMcpToken(req.query && req.query.key);
  if (!user) return res.status(401).json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Invalid connection key" } });

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = null; } }
  if (!body) return res.status(400).json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });

  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => handleRpc(user, m)))).filter(Boolean);
    return out.length ? res.status(200).json(out) : res.status(202).end();
  }
  const out = await handleRpc(user, body);
  return out ? res.status(200).json(out) : res.status(202).end();
}
