// Guest reviews: after check-out the guest gets a private link to review their stay.
// Reviews are shown on the website only after the owner approves them.
const express = require("express");
const db = require("./db");
const { requireRole } = require("./auth");
const { h, text, BookingError } = require("./util");
const { rateLimit, randomToken } = require("./security");

const MANAGERS = requireRole("owner", "manager");
const OWNER = requireRole("owner");
const monthOf = (iso) => new Date(iso + "T12:00:00Z").toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
const shortName = (full) => { const p = String(full || "Guest").trim().split(/\s+/); return p.length > 1 ? `${p[0]} ${p[p.length - 1][0]}.` : p[0]; };

// Make (or reuse) the secret link for a booking's review. Called at check-out.
async function reviewLink(ref, base) {
  const { rows } = await db.query("SELECT id, review_token FROM bookings WHERE ref = $1", [ref]);
  if (!rows[0]) return null;
  let t = rows[0].review_token;
  if (!t) { t = randomToken(18); await db.query("UPDATE bookings SET review_token = $2 WHERE id = $1", [rows[0].id, t]); }
  return `${base.replace(/\/$/, "")}/review?ref=${encodeURIComponent(ref)}&t=${t}`;
}

async function bookingFor(ref, t) {
  const token = String(t || "");
  if (token.length < 10) return null;
  const { rows } = await db.query("SELECT id, ref, guest_name, checkin, checkout, status, review_token FROM bookings WHERE ref = $1", [String(ref || "").toUpperCase()]);
  const b = rows[0];
  if (!b || b.review_token !== token) return null;
  return b;
}

const publicReviews = express.Router();

publicReviews.get("/", h(async (req, res) => {
  const { rows } = await db.query("SELECT name, rating, comment, reply, stay_month, created_at FROM reviews WHERE status = 'approved' ORDER BY created_at DESC LIMIT 30");
  const { rows: s } = await db.query("SELECT COUNT(*)::int AS n, AVG(rating)::float AS avg FROM reviews WHERE status = 'approved'");
  res.json({ reviews: rows, count: Number(s[0].n), average: s[0].avg ? Math.round(Number(s[0].avg) * 10) / 10 : null });
}));

publicReviews.get("/booking", rateLimit({ windowMs: 60e3, max: 20 }), h(async (req, res) => {
  const b = await bookingFor(req.query.ref, req.query.t);
  if (!b) return res.status(404).json({ error: "This review link isn't valid. Please use the link in your email." });
  const { rows } = await db.query("SELECT id FROM reviews WHERE booking_id = $1", [b.id]);
  res.json({ ref: b.ref, name: shortName(b.guest_name), stay: monthOf(db.toISODate(b.checkin)), already: rows.length > 0 });
}));

publicReviews.post("/", rateLimit({ windowMs: 60 * 60e3, max: 10 }), h(async (req, res) => {
  const body = req.body || {};
  const b = await bookingFor(body.ref, body.t);
  if (!b) throw new BookingError("This review link isn't valid. Please use the link in your email.", 404);
  if (!["checked_out", "checked_in"].includes(b.status)) throw new BookingError("You can review your stay once you've checked out.");
  const rating = parseInt(body.rating, 10);
  if (!(rating >= 1 && rating <= 5)) throw new BookingError("Please choose a rating from 1 to 5 stars.");
  if (!body.consent) throw new BookingError("Please tick the box so we can show your review on our website.");
  const { rows } = await db.query("SELECT id FROM reviews WHERE booking_id = $1", [b.id]);
  if (rows.length) throw new BookingError("Thank you, you've already reviewed this stay.", 409);
  const name = text(body.name, 60) || shortName(b.guest_name);
  await db.query("INSERT INTO reviews (booking_id, name, rating, comment, stay_month) VALUES ($1,$2,$3,$4,$5)",
    [b.id, name, rating, text(body.comment, 2000) || null, monthOf(db.toISODate(b.checkin))]);
  require("./public").bump("review");
  res.status(201).json({ ok: true });
}));

/* ---------------- staff side ---------------- */

const staffReviews = express.Router();

staffReviews.get("/reviews", MANAGERS, h(async (req, res) => {
  const { rows } = await db.query(
    `SELECT r.*, b.ref FROM reviews r LEFT JOIN bookings b ON b.id = r.booking_id ORDER BY r.created_at DESC LIMIT 300`
  );
  res.json({ reviews: rows, pending: rows.filter((r) => r.status === "pending").length });
}));

// Owner decides what appears on the website, and can add a short public reply.
staffReviews.post("/reviews/:id", OWNER, h(async (req, res) => {
  const status = String(req.body?.status || "");
  if (!["approved", "hidden", "pending"].includes(status)) throw new BookingError("Choose approve or hide.");
  await db.query("UPDATE reviews SET status = $2, reply = $3 WHERE id = $1", [parseInt(req.params.id, 10), status, text(req.body?.reply, 1000) || null]);
  res.json({ ok: true });
}));

module.exports = { publicReviews, staffReviews, reviewLink };
