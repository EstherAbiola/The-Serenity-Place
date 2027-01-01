// Price reviews: when prices or peak periods go up, the owner can see which upcoming bookings
// now cost more, update them and email each guest the new price and the difference.
// Also sends a formal notice of peak periods to guests with upcoming stays.
const express = require("express");
const db = require("./db");
const { requireRole } = require("./auth");
const { h, text, BookingError } = require("./util");
const booking = require("./booking");
const email = require("./email");

const OWNER = requireRole("owner");
const router = express.Router();
const ACTIVE = ["pending", "confirmed", "needs_attention"];

// Upcoming bookings whose price at today's rates is higher than what was agreed.
async function reviewList() {
  const today = booking.todayLagos();
  const { rows } = await db.query(
    `SELECT b.*, t.name AS room_type_name FROM bookings b JOIN room_types t ON t.id = b.room_type_id
      WHERE b.status IN ('pending','confirmed','needs_attention') AND b.checkin >= $1 ORDER BY b.checkin`,
    [today]
  );
  if (!rows.length) return [];
  const types = Object.fromEntries((await booking.getRoomTypes()).map((t) => [t.id, t]));
  const peaks = await booking.getPeakPeriods();
  const { rows: pays } = await db.query("SELECT booking_id, amount FROM payments WHERE status = 'success'");
  const paid = new Map();
  for (const p of pays) paid.set(p.booking_id, (paid.get(p.booking_id) || 0) + Number(p.amount));
  const out = [];
  for (const b of rows) {
    const type = types[b.room_type_id];
    if (!type) continue;
    const nights = booking.nightsBetween(db.toISODate(b.checkin), db.toISODate(b.checkout));
    const now = booking.priceNights(type, nights, peaks).reduce((s, n) => s + n.price, 0) * b.beds_count;
    if (now > Number(b.amount)) {
      out.push({
        ref: b.ref, guest_name: b.guest_name, guest_email: b.guest_email, status: b.status,
        room_type: b.room_type_name, checkin: db.toISODate(b.checkin), checkout: db.toISODate(b.checkout), beds: b.beds_count,
        old_amount: Number(b.amount), new_amount: now, difference: now - Number(b.amount), paid: paid.get(b.id) || 0,
      });
    }
  }
  return out;
}

router.get("/price-review", OWNER, h(async (req, res) => res.json({ bookings: await reviewList() })));

// Apply the new price to chosen bookings and email each guest. Prices only ever go up here.
router.post("/price-review/apply", OWNER, h(async (req, res) => {
  const refs = Array.isArray(req.body?.refs) ? req.body.refs.map((r) => String(r).toUpperCase()).slice(0, 500) : [];
  if (!refs.length) throw new BookingError("Choose at least one booking.");
  const note = text(req.body?.note, 400);
  const list = (await reviewList()).filter((b) => refs.includes(b.ref));
  let emailed = 0;
  for (const x of list) {
    const { rows } = await db.query("UPDATE bookings SET amount = $2 WHERE ref = $1 AND amount < $2 RETURNING id", [x.ref, x.new_amount]);
    if (!rows.length) continue;
    await db.query("INSERT INTO booking_events (booking_id, action, note, user_id) VALUES ($1,'price_reviewed',$2,$3)",
      [rows[0].id, `Price reviewed upward: ₦${x.old_amount.toLocaleString("en-NG")} → ₦${x.new_amount.toLocaleString("en-NG")}${note ? ". " + note : ""}`, req.user.id]);
    const b = await booking.getBooking(x.ref);
    if (email.priceReview(b, { oldAmount: x.old_amount, newAmount: x.new_amount, paid: x.paid, note })) emailed++;
  }
  res.json({ updated: list.length, emailed, without_email: list.length - emailed });
}));

// Peak periods from today onwards, with the price per room type.
async function upcomingPeaks() {
  const today = booking.todayLagos();
  const types = (await booking.getRoomTypes()).filter((t) => !t.coming_soon);
  return (await booking.getPeakPeriods())
    .filter((p) => p.end_date >= today)
    .map((p) => ({ name: p.name, start_date: p.start_date, end_date: p.end_date,
      prices: types.map((t) => ({ name: t.name, price: p.rates[t.id] != null ? p.rates[t.id] : Number(t.base_price) })) }));
}

router.get("/peak-notice", OWNER, h(async (req, res) => {
  const peaks = await upcomingPeaks();
  const { rows } = await db.query(
    "SELECT COUNT(DISTINCT lower(guest_email))::int AS n FROM bookings WHERE status IN ('pending','confirmed','needs_attention') AND checkout >= $1 AND guest_email IS NOT NULL",
    [booking.todayLagos()]
  );
  const { rows: w } = await db.query("SELECT COUNT(*)::int AS n FROM waitlist");
  res.json({ peaks, guests: Number(rows[0].n), waitlist: Number(w[0].n) });
}));

router.post("/peak-notice", OWNER, h(async (req, res) => {
  const peaks = await upcomingPeaks();
  if (!peaks.length) throw new BookingError("There are no upcoming peak periods to announce. Add them in Settings first.");
  const note = text(req.body?.note, 600);
  const { rows } = await db.query(
    "SELECT guest_email, MIN(guest_name) AS name FROM bookings WHERE status IN ('pending','confirmed','needs_attention') AND checkout >= $1 AND guest_email IS NOT NULL GROUP BY guest_email",
    [booking.todayLagos()]
  );
  const seen = new Set();
  let sent = 0;
  for (const r of rows) {
    const e = String(r.guest_email).toLowerCase();
    if (seen.has(e)) continue; seen.add(e);
    if (email.peakNotice(e, r.name, peaks, note)) sent++;
  }
  if (req.body?.include_waitlist) {
    const base = (process.env.PUBLIC_URL || `${req.protocol}://${req.get("host")}`).replace(/\/$/, "");
    const { rows: w } = await db.query("SELECT email, name, token FROM waitlist");
    for (const x of w) {
      const e = String(x.email).toLowerCase();
      if (seen.has(e)) continue; seen.add(e);
      if (email.peakNotice(e, x.name, peaks, note, `${base}/api/waitlist/unsubscribe?t=${x.token}`)) sent++;
    }
  }
  res.json({ sent });
}));

module.exports = router;
