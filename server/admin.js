// Owner tools: booking protection and privacy settings, activity log, website visits and data backup.
const express = require("express");
const db = require("./db");
const { requireRole } = require("./auth");
const { h, getSetting, setSetting, toInt, csv, sendCsv, isDate, addDays, BookingError } = require("./util");
const { todayLagos } = require("./booking");

const OWNER = requireRole("owner");
const router = express.Router();

/* ---------------- booking protection & privacy settings ---------------- */

const SECURITY_DEFAULTS = {
  online_max_active: "2",        // upcoming online reservations one email/phone can hold
  online_max_beds: "8",          // beds per online reservation
  online_max_days_ahead: "365",  // how far ahead guests can reserve online
  auto_noshow: "1",              // release unpaid online reservations after the check-in day
  cv_retention_months: "6",      // delete CVs of unsuccessful applicants after this long
  enquiry_retention_months: "12",
};

async function loadSecurity() {
  const out = {};
  for (const [k, d] of Object.entries(SECURITY_DEFAULTS)) out[k] = Number(await getSetting(k, d));
  out.auto_noshow = out.auto_noshow !== 0;
  out.turnstile = !!(process.env.TURNSTILE_SITE_KEY && process.env.TURNSTILE_SECRET_KEY);
  out.session_secret = !!process.env.SESSION_SECRET;
  out.notify_email = !!process.env.NOTIFY_EMAIL;
  return out;
}

router.get("/settings/security", OWNER, h(async (req, res) => res.json(await loadSecurity())));

router.post("/settings/security", OWNER, h(async (req, res) => {
  const b = req.body || {};
  const num = { online_max_active: [1, 20, "Reservations per guest"], online_max_beds: [1, 40, "Beds per online reservation"],
    online_max_days_ahead: [7, 730, "Days ahead"], cv_retention_months: [1, 36, "CV retention"], enquiry_retention_months: [1, 60, "Enquiry retention"] };
  for (const [k, [min, max, name]] of Object.entries(num)) if (b[k] != null && b[k] !== "") await setSetting(k, toInt(b[k], { min, max, name }));
  if (b.auto_noshow != null) await setSetting("auto_noshow", b.auto_noshow ? "1" : "0");
  res.json(await loadSecurity());
}));

/* ---------------- activity log ---------------- */

async function activity(q) {
  const where = [], params = [];
  if (isDate(q.from)) { params.push(`${q.from}T00:00:00+01:00`); where.push(`at >= $${params.length}`); }
  if (isDate(q.to)) { params.push(`${addDays(q.to, 1)}T00:00:00+01:00`); where.push(`at < $${params.length}`); }
  if (q.user) { params.push(parseInt(q.user, 10)); where.push(`user_id = $${params.length}`); }
  if (q.outcome === "problems") where.push("outcome <> 'ok'");
  const { rows } = await db.query(
    `SELECT id, at, user_id, user_name, action, detail, ip, outcome FROM audit_log ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY at DESC, id DESC LIMIT ${q.limit || 500}`,
    params
  );
  return rows;
}

router.get("/activity", OWNER, h(async (req, res) => {
  const rows = await activity(req.query);
  const { rows: users } = await db.query("SELECT id, name FROM users ORDER BY name");
  res.json({ entries: rows, users });
}));

router.get("/activity.csv", OWNER, h(async (req, res) => {
  const rows = await activity({ ...req.query, limit: 20000 });
  sendCsv(res, "serenity-activity-log.csv", csv(rows, [
    { label: "When (Lagos)", get: (r) => new Date(r.at).toLocaleString("en-GB", { timeZone: "Africa/Lagos" }) },
    { label: "Who", get: (r) => r.user_name || "Not logged in" }, { label: "What", get: "action" },
    { label: "Result", get: "outcome" }, { label: "Detail", get: "detail" }, { label: "Device address", get: "ip" },
  ]));
}));

/* ---------------- website visits ---------------- */

router.get("/analytics", OWNER, h(async (req, res) => {
  const days = Math.min(365, Math.max(7, parseInt(req.query.days, 10) || 30));
  const to = todayLagos(), from = addDays(to, -(days - 1));
  const { rows } = await db.query("SELECT day, event, item, n FROM site_stats WHERE day >= $1 AND day <= $2", [from, to]);
  const sum = (ev, item) => rows.filter((r) => r.event === ev && (item == null || r.item === item)).reduce((s, r) => s + Number(r.n), 0);
  const group = (ev) => {
    const m = {};
    for (const r of rows.filter((x) => x.event === ev)) m[r.item || "—"] = (m[r.item || "—"] || 0) + Number(r.n);
    return Object.entries(m).sort((a, b) => b[1] - a[1]).map(([name, n]) => ({ name, n }));
  };
  const daily = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const iso = d;
    daily.push({ day: iso, views: rows.filter((r) => r.event === "view" && String(db.toISODate(r.day)) === iso).reduce((s, r) => s + Number(r.n), 0) });
  }
  res.json({
    from, to, days,
    totals: {
      views: sum("view"), book_start: sum("book_start"), book_details: sum("book_details"), book_review: sum("book_review"),
      booked: sum("booked"), enquiries: sum("enquiry"), waitlist: sum("waitlist"), applications: sum("apply"),
      whatsapp: sum("whatsapp"), calls: sum("call"),
    },
    pages: group("view"), sources: group("source").slice(0, 10), devices: group("device"), daily,
  });
}));

/* ---------------- full data backup ---------------- */

const TABLES = ["settings", "room_types", "rooms", "beds", "peak_periods", "peak_rates", "users", "bookings", "booking_nights", "payments",
  "booking_events", "expenses", "shifts", "attendance", "staff_targets", "staff_pay", "payroll", "extra_payments", "birthday_wishes",
  "jobs", "applications", "staff_documents", "enquiries", "waitlist", "site_stats", "email_log", "audit_log"];
const FILE_COLUMNS = ["receipt", "work_doc", "cv", "file"];

router.get("/backup.json", OWNER, h(async (req, res) => {
  const withFiles = req.query.files === "1";
  const out = { app: "Serenity Place Residences", made_at: new Date().toISOString(), includes_files: withFiles, tables: {} };
  for (const t of TABLES) {
    try {
      const { rows } = await db.query(`SELECT * FROM ${t}`);
      out.tables[t] = rows.map((r) => {
        const x = { ...r };
        delete x.password_hash; // never leaves the database
        if (!withFiles) for (const c of FILE_COLUMNS) if (x[c]) x[c] = "[file not included]";
        return x;
      });
    } catch (e) {
      out.tables[t] = { error: e.message };
    }
  }
  const day = todayLagos();
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="serenity-backup-${day}${withFiles ? "-with-files" : ""}.json"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.send(JSON.stringify(out, null, 1));
}));

/* ---------------- privacy clean-up (runs every hour) ---------------- */

async function privacyCleanup() {
  if (!db.isReady()) return;
  try {
    const cvMonths = Number(await getSetting("cv_retention_months", SECURITY_DEFAULTS.cv_retention_months));
    const enqMonths = Number(await getSetting("enquiry_retention_months", SECURITY_DEFAULTS.enquiry_retention_months));
    const cvCut = new Date(Date.now() - cvMonths * 30.44 * 864e5);
    const enqCut = new Date(Date.now() - enqMonths * 30.44 * 864e5);
    // CVs of people we didn't hire are deleted; the application record (name, role, date) stays.
    const cvs = await db.query(
      "UPDATE applications SET cv = NULL, cv_name = NULL, cv_deleted_at = NOW() WHERE cv IS NOT NULL AND status <> 'hired' AND created_at < $1 RETURNING id",
      [cvCut]
    );
    const enq = await db.query("DELETE FROM enquiries WHERE created_at < $1 AND status <> 'new' RETURNING id", [enqCut]);
    if (cvs.rows.length || enq.rows.length) console.log(`[privacy] Deleted ${cvs.rows.length} old CV(s) and ${enq.rows.length} old enquiry(ies).`);
  } catch (e) {
    console.error("[privacy] clean-up failed:", e.message);
  }
}

module.exports = { router, privacyCleanup, loadSecurity, BookingError };
