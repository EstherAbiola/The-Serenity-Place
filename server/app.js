// HTTP routes: the public website, the booking API and the start of the staff/owner API.
const path = require("path");
const express = require("express");
const db = require("./db");
const booking = require("./booking");
const auth = require("./auth");
const email = require("./email");
const audit = require("./audit");
const { headers, rateLimit, botCheck, turnstileSiteKey } = require("./security");
const { publicRouter, inbox, bump } = require("./public");
// Wrap async handlers so errors reach the error handler.
const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const PAGES = new Set(["/", "/staff", "/careers", "/privacy", "/terms", "/index", "/groups", "/my-booking", "/review"]);

function createApp() {
  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use(headers);
  // Small JSON bodies everywhere, except expenses which may carry a receipt photo.
  const smallJson = express.json({ limit: "50kb" });
  const receiptJson = express.json({ limit: "2mb" });
  const cvJson = express.json({ limit: "4mb" });
  app.use((req, res, next) => {
    if (req.path.startsWith("/api/careers/apply")) return cvJson(req, res, next);
    if (req.path.startsWith("/api/expenses") || req.path.startsWith("/api/hr")) return cvJson(req, res, next);
    if (req.path.startsWith("/api/team/payroll") || req.path.startsWith("/api/team/extras")) return receiptJson(req, res, next);
    return smallJson(req, res, next);
  });
  app.use(h(auth.loadUser));
  app.use("/api", audit.middleware);

  // Until the database is connected, API calls get a clear "try again shortly" answer.
  app.use("/api", (req, res, next) => {
    if (db.isReady() || req.path === "/health") return next();
    res.status(503).json({ error: "Online booking is temporarily unavailable. Please try again in a few minutes or contact us.", code: "db_unavailable" });
  });

  const api = express.Router();

  api.get("/health", (req, res) => res.status(db.isReady() ? 200 : 503).json({ ok: db.isReady(), db_connected: db.isReady(), persistent_db: db.isPersistent(), payment_mode: "pay_on_arrival" }));

  // Public: room types, prices and peak periods for the website.
  api.get("/config", h(async (req, res) => {
    const types = await booking.getRoomTypes();
    const peaks = await booking.getPeakPeriods();
    res.json({
      payment_mode: "pay_on_arrival",
      today: booking.todayLagos(),
      turnstile_site_key: turnstileSiteKey(),
      max_days_ahead: await booking.maxDaysAhead(),
      price_note: email.PRICE_NOTE,
      room_types: types.map((t) => ({
        id: t.id, name: t.name, description: t.description, unit: t.unit, base_price: Number(t.base_price),
        capacity_label: t.capacity_label, tag: t.tag, coming_soon: t.coming_soon,
      })),
      peak_periods: peaks,
    });
  }));

  api.get("/availability", rateLimit({ windowMs: 60e3, max: 60 }), h(async (req, res) => {
    const { checkin, checkout, gender } = req.query;
    res.json(await booking.availability({ checkin, checkout, gender: gender || undefined }));
  }));

  api.post("/bookings", rateLimit({ windowMs: 10 * 60e3, max: 10 }), rateLimit({ windowMs: 24 * 3600e3, max: 20 }), h(async (req, res) => {
    const bot = await botCheck(req.body || {}, req.ip);
    if (bot === "bot") return res.status(400).json({ error: "Something went wrong. Please refresh the page and try again." });
    if (bot === "captcha") return res.status(400).json({ error: "Please complete the “I'm not a robot” check and try again.", code: "captcha" });
    const result = await booking.createBooking(req.body || {}, { channel: "online" });
    bump("booked", result.room_type.id);
    email.bookingConfirmation(await booking.getBooking(result.ref));
    res.status(201).json(result);
  }));

  // Look up a booking: the guest must know both the reference and their email.
  api.get("/bookings/:ref", rateLimit({ windowMs: 60e3, max: 20 }), h(async (req, res) => {
    const b = await booking.getBooking(String(req.params.ref).toUpperCase());
    const email = String(req.query.email || "").trim().toLowerCase();
    if (!b || !b.guest.email || b.guest.email !== email) return res.status(404).json({ error: "Booking not found." });
    res.json(b);
  }));

  // Staff and owner login.
  api.post("/auth/login", rateLimit({ windowMs: 15 * 60e3, max: 10, message: "Too many login attempts from this device. Please wait 15 minutes." }), h(auth.login));
  api.post("/auth/logout", auth.logout);
  api.post("/auth/password", auth.requireRole(), h(auth.changePassword));
  api.get("/auth/setup", h(auth.setupStatus));
  api.post("/auth/setup", rateLimit({ windowMs: 15 * 60e3, max: 10 }), h(auth.setupOwner));
  api.get("/auth/me", (req, res) => (req.user ? res.json({ user: req.user }) : res.status(401).json({ error: "Not logged in." })));

  // Front desk, managers and owner.
  api.use("/staff", require("./staff"));
  api.use("/owner", require("./owner"));
  api.use("/owner", require("./admin").router);
  api.use("/owner", require("./pricing"));
  api.use("/inbox", inbox);
  api.use("/inbox", require("./reviews").staffReviews);
  api.use("/reviews", require("./reviews").publicReviews);
  api.use("/", publicRouter);
  api.use("/expenses", require("./expenses"));
  api.use("/team", require("./team"));
  api.use("/careers", require("./careers"));
  api.use("/hr", require("./hr"));

  api.use((req, res) => res.status(404).json({ error: "Not found." }));
  app.use("/api", api);

  // robots.txt and sitemap.xml use whatever address the site is served on.
  const siteBase = (req) => (process.env.PUBLIC_URL || `${req.protocol}://${req.get("host")}`).replace(/\/$/, "");
  app.get("/robots.txt", (req, res) => {
    res.type("text/plain").send(`User-agent: *\nAllow: /\nDisallow: /staff\nDisallow: /api/\n\nSitemap: ${siteBase(req)}/sitemap.xml\n`);
  });
  app.get("/sitemap.xml", (req, res) => {
    const base = siteBase(req);
    const urls = ["/", "/groups", "/careers", "/privacy", "/terms"].map((p) => `<url><loc>${base}${p}</loc></url>`).join("");
    res.type("application/xml").send(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`);
  });

  // "/STAFF" or "/Careers" (capital letters) go to the real lowercase page.
  app.use((req, res, next) => {
    if (req.method === "GET" && !req.path.startsWith("/api/") && !req.path.startsWith("/assets/") && /[A-Z]/.test(req.path)) {
      const lower = req.path.toLowerCase();
      if (PAGES.has(lower.replace(/\/+$/, "").replace(/\.html$/, "") || "/")) return res.redirect(301, lower + req.originalUrl.slice(req.path.length));
    }
    next();
  });

  // "/staff/" and "/careers/" (with a trailing slash) go to the same page as "/staff" and "/careers".
  app.use((req, res, next) => {
    if (req.method === "GET" && req.path.length > 1 && req.path.endsWith("/") && !req.path.startsWith("/api/")) {
      const q = req.originalUrl.slice(req.path.length);
      return res.redirect(301, req.path.replace(/\/+$/, "") + q);
    }
    next();
  });

  // Website files.
  const pub = path.join(__dirname, "..", "public");
  // Pages are always re-checked so updates show straight away; images can be cached for a day.
  const noCache = (res) => res.setHeader("Cache-Control", "no-cache");
  app.use(express.static(pub, {
    extensions: ["html"],
    setHeaders: (res, file) => (file.endsWith(".html") ? noCache(res) : res.setHeader("Cache-Control", "public, max-age=86400")),
  }));
  // Anything else: a friendly "page not found" with a real 404 status (so search engines don't index it).
  app.use((req, res) => {
    noCache(res);
    if (req.method !== "GET" && req.method !== "HEAD") return res.status(404).json({ error: "Not found." });
    res.status(404).sendFile(path.join(pub, "404.html"));
  });

  // Errors.
  app.use((err, req, res, next) => {
    if (err instanceof booking.BookingError) return res.status(err.status).json({ error: err.message, code: err.code });
    if (err.type === "entity.parse.failed") return res.status(400).json({ error: "Invalid request." });
    if (err.type === "entity.too.large") return res.status(413).json({ error: "That upload is too large. Please use a smaller photo." });
    console.error(err);
    res.status(500).json({ error: "Something went wrong on our side. Please try again." });
  });

  return app;
}

module.exports = { createApp };
