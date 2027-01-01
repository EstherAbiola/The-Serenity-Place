// Public website forms (contact, "notify me" list) and visit counting, plus the staff inbox for them.
const express = require("express");
const db = require("./db");
const { requireRole } = require("./auth");
const { h, text, BookingError, sendCsv, csv } = require("./util");
const { rateLimit, botCheck, randomToken } = require("./security");
const email = require("./email");
const { todayLagos } = require("./booking");

const MANAGERS = requireRole("owner", "manager");
const OWNER = requireRole("owner");
const isEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
const INTERESTS = { opening: "Opening news", private: "Private rooms", exec: "Executive rooms" };

const publicRouter = express.Router();

// Count one visit or step. Nothing personal is stored: no cookies, no IP address, no names.
async function bump(event, item = "") {
  try {
    const day = todayLagos();
    const it = String(item).slice(0, 80);
    const r = await db.query("UPDATE site_stats SET n = n + 1 WHERE day = $1 AND event = $2 AND item = $3 RETURNING n", [day, event, it]);
    if (!r.rows.length) {
      try { await db.query("INSERT INTO site_stats (day, event, item, n) VALUES ($1,$2,$3,1)", [day, event, it]); }
      catch { await db.query("UPDATE site_stats SET n = n + 1 WHERE day = $1 AND event = $2 AND item = $3", [day, event, it]); }
    }
  } catch (e) { console.error("[stats]", e.message); }
}

const EVENTS = new Set(["view", "book_start", "book_details", "book_review", "enquiry_open", "whatsapp", "call", "careers_view", "directions"]);
const BOT_UA = /bot|crawl|spider|slurp|preview|monitor|uptime|curl|wget|python|headless/i;

publicRouter.post("/track", rateLimit({ windowMs: 60e3, max: 60 }), h(async (req, res) => {
  const b = req.body || {};
  const ev = String(b.e || "");
  if (!EVENTS.has(ev) || BOT_UA.test(req.get("user-agent") || "")) return res.status(204).end();
  await bump(ev, text(b.k, 60));
  if (ev === "view") {
    // Where visitors come from, and on what kind of device (no personal data).
    let src = "Direct";
    try { if (b.r) { const host = new URL(String(b.r)).hostname.replace(/^www\./, ""); if (host && host !== req.hostname) src = host; } } catch { /* ignore */ }
    if (b.u) src = "Campaign: " + text(b.u, 40);
    await bump("source", src);
    await bump("device", /Mobi|Android|iPhone/i.test(req.get("user-agent") || "") ? "Phone" : "Computer");
  }
  res.status(204).end();
}));

publicRouter.post("/enquiry", rateLimit({ windowMs: 60 * 60e3, max: 5, message: "Too many messages from this device. Please call or WhatsApp us instead." }), h(async (req, res) => {
  const b = req.body || {};
  const bot = await botCheck(b, req.ip);
  if (bot === "bot") return res.status(201).json({ ok: true });
  if (bot === "captcha") throw new BookingError("Please complete the “I'm not a robot” check and try again.", 400, "captcha");
  const kind = b.kind === "group" ? "group" : "contact";
  const q = { name: text(b.name, 120), phone: text(b.phone, 30), email: text(b.email, 160).toLowerCase(), message: text(b.message, 3000) };
  if (!q.name) throw new BookingError("Please enter your name.");
  if (!q.phone && !q.email) throw new BookingError("Please give a phone number or email so we can reply.");
  if (q.phone && !/^[+0-9 ()-]{7,20}$/.test(q.phone)) throw new BookingError("Please enter a valid phone number.");
  if (q.email && !isEmail(q.email)) throw new BookingError("Please enter a valid email address.");
  if (kind === "group") {
    // Group request: the details are kept together as one readable message for the team.
    const size = parseInt(b.group_size, 10);
    if (!Number.isInteger(size) || size < 2 || size > 1000) throw new BookingError("Please enter how many people are in your group.");
    const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ""));
    if (!isDate(b.checkin) || !isDate(b.checkout) || b.checkout <= b.checkin) throw new BookingError("Please choose your arrival and departure dates.");
    const lines = [
      `GROUP REQUEST: ${size} people`,
      text(b.organisation, 120) ? `Group / organisation: ${text(b.organisation, 120)}` : null,
      `Dates: ${b.checkin} to ${b.checkout}`,
      `Female: ${parseInt(b.female, 10) || 0} · Male: ${parseInt(b.male, 10) || 0}`,
      text(b.purpose, 200) ? `Purpose: ${text(b.purpose, 200)}` : null,
      q.message ? `Notes: ${q.message}` : null,
    ].filter(Boolean);
    q.message = lines.join("\n");
  } else if (q.message.length < 3) throw new BookingError("Please write your message.");
  if (!b.consent) throw new BookingError("Please agree to the privacy policy so we can reply to you.");
  await db.query("INSERT INTO enquiries (name, phone, email, message, kind) VALUES ($1,$2,$3,$4,$5)", [q.name, q.phone || null, q.email || null, q.message, kind]);
  email.enquiryReceived(q, kind);
  bump(kind === "group" ? "group_enquiry" : "enquiry");
  res.status(201).json({ ok: true });
}));

publicRouter.post("/waitlist", rateLimit({ windowMs: 60 * 60e3, max: 5, message: "Too many sign-ups from this device. Please try again later." }), h(async (req, res) => {
  const b = req.body || {};
  const bot = await botCheck(b, req.ip);
  if (bot === "bot") return res.status(201).json({ ok: true });
  if (bot === "captcha") throw new BookingError("Please complete the “I'm not a robot” check and try again.", 400, "captcha");
  const w = { name: text(b.name, 120), email: text(b.email, 160).toLowerCase(), phone: text(b.phone, 30) };
  if (!isEmail(w.email)) throw new BookingError("Please enter a valid email address.");
  if (w.phone && !/^[+0-9 ()-]{7,20}$/.test(w.phone)) throw new BookingError("Please enter a valid phone number, or leave it empty.");
  if (!b.consent) throw new BookingError("Please tick the box to agree to receive updates from us.");
  const interests = (Array.isArray(b.interests) ? b.interests : ["opening"]).filter((x) => INTERESTS[x]);
  const list = (interests.length ? interests : ["opening"]).join(",");
  const { rows } = await db.query("SELECT id, interests FROM waitlist WHERE email = $1", [w.email]);
  if (rows.length) {
    const merged = [...new Set([...String(rows[0].interests || "").split(","), ...list.split(",")].filter(Boolean))].join(",");
    await db.query("UPDATE waitlist SET interests = $2, name = COALESCE($3, name), phone = COALESCE($4, phone) WHERE id = $1", [rows[0].id, merged, w.name || null, w.phone || null]);
    return res.status(201).json({ ok: true, already: true });
  }
  const token = randomToken(18);
  await db.query("INSERT INTO waitlist (name, email, phone, interests, token) VALUES ($1,$2,$3,$4,$5)", [w.name || null, w.email, w.phone || null, list, token]);
  const base = process.env.PUBLIC_URL || `${req.protocol}://${req.get("host")}`;
  email.waitlistWelcome(w, `${base.replace(/\/$/, "")}/api/waitlist/unsubscribe?t=${token}`);
  bump("waitlist");
  res.status(201).json({ ok: true });
}));

// One-click removal from the list (link in every waitlist email).
publicRouter.get("/waitlist/unsubscribe", h(async (req, res) => {
  const t = String(req.query.t || "");
  if (t.length >= 10) await db.query("DELETE FROM waitlist WHERE token = $1", [t]);
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(`<!DOCTYPE html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Removed</title>
    <body style="font-family:Arial,sans-serif;background:#faf7f0;color:#26301b;display:grid;place-items:center;min-height:90vh;text-align:center">
    <div><h2 style="color:#344323">You've been removed from our list</h2><p>You won't get any more updates from Serenity Place Residences.</p><p><a href="/" style="color:#5a7037">Back to the website</a></p></div></body>`);
}));

/* ---------------- staff inbox ---------------- */

const inbox = express.Router();

inbox.get("/enquiries", MANAGERS, h(async (req, res) => {
  const { rows } = await db.query(
    "SELECT e.*, u.name AS handled_by_name FROM enquiries e LEFT JOIN users u ON u.id = e.handled_by ORDER BY e.created_at DESC LIMIT 300"
  );
  res.json({ enquiries: rows, new_count: rows.filter((r) => r.status === "new").length });
}));

inbox.post("/enquiries/:id", MANAGERS, h(async (req, res) => {
  const status = String(req.body?.status || "");
  if (!["new", "replied", "closed"].includes(status)) throw new BookingError("Choose a status.");
  await db.query("UPDATE enquiries SET status = $2, note = $3, handled_by = $4 WHERE id = $1",
    [parseInt(req.params.id, 10), status, text(req.body?.note, 500) || null, req.user.id]);
  res.json({ ok: true });
}));

inbox.get("/waitlist", MANAGERS, h(async (req, res) => {
  const { rows } = await db.query("SELECT id, name, email, phone, interests, created_at FROM waitlist ORDER BY created_at DESC");
  const counts = {};
  for (const r of rows) for (const i of String(r.interests || "").split(",")) if (i) counts[i] = (counts[i] || 0) + 1;
  res.json({ people: rows, total: rows.length, counts, labels: INTERESTS });
}));

inbox.get("/waitlist.csv", OWNER, h(async (req, res) => {
  const { rows } = await db.query("SELECT name, email, phone, interests, created_at FROM waitlist ORDER BY created_at");
  sendCsv(res, "serenity-waitlist.csv", csv(rows, [
    { label: "Name", get: "name" }, { label: "Email", get: "email" }, { label: "Phone", get: "phone" },
    { label: "Interested in", get: (r) => String(r.interests || "").split(",").map((i) => INTERESTS[i] || i).join("; ") },
    { label: "Joined", get: (r) => new Date(r.created_at).toISOString().slice(0, 10) },
  ]));
}));

// Remove someone on request (their right to have their data deleted).
inbox.post("/waitlist/:id/delete", OWNER, h(async (req, res) => {
  await db.query("DELETE FROM waitlist WHERE id = $1", [parseInt(req.params.id, 10)]);
  res.json({ ok: true });
}));

module.exports = { publicRouter, inbox, bump };
