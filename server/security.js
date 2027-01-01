// Security helpers: browser protection headers, rate limits, bot checks and password rules.
const crypto = require("crypto");

/* ---------------- browser protection headers ---------------- */

// What the pages are allowed to load. Pages use inline scripts and styles, Google Fonts,
// and (only if switched on) Cloudflare Turnstile for the "I'm not a robot" check.
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob: https:",
  "connect-src 'self' https://challenges.cloudflare.com",
  "frame-src https://challenges.cloudflare.com https://www.google.com https://maps.google.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join("; ");

function headers(req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Content-Security-Policy", CSP);
  res.setHeader("Permissions-Policy", "camera=(self), microphone=(), geolocation=(), payment=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  // Tell browsers to always use HTTPS, but only once the site is actually served over HTTPS.
  if (req.secure) res.setHeader("Strict-Transport-Security", "max-age=15552000");
  next();
}

/* ---------------- rate limits ---------------- */

const limiters = [];
// Per-IP limit for a group of routes. Old entries are cleared every few minutes.
function rateLimit({ windowMs, max, message }) {
  const hits = new Map();
  limiters.push({ hits, windowMs });
  return (req, res, next) => {
    const key = req.ip;
    const now = Date.now();
    const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
    list.push(now);
    hits.set(key, list);
    if (list.length > max) return res.status(429).json({ error: message || "Too many requests. Please wait a moment and try again." });
    next();
  };
}
setInterval(() => {
  const now = Date.now();
  for (const { hits, windowMs } of limiters) {
    for (const [k, list] of hits) if (!list.some((t) => now - t < windowMs)) hits.delete(k);
  }
}, 5 * 60e3).unref();

/* ---------------- bot checks for public forms ---------------- */

// Optional Cloudflare Turnstile ("I'm not a robot"). Switched on only when both keys are set.
const turnstileSiteKey = () => (process.env.TURNSTILE_SITE_KEY && process.env.TURNSTILE_SECRET_KEY ? process.env.TURNSTILE_SITE_KEY : null);

async function verifyTurnstile(token, ip) {
  if (!turnstileSiteKey()) return true;
  if (!token || typeof token !== "string") return false;
  try {
    const body = new URLSearchParams({ secret: process.env.TURNSTILE_SECRET_KEY, response: token.slice(0, 2048), remoteip: ip || "" });
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body, signal: AbortSignal.timeout(8000) });
    const data = await r.json();
    return !!data.success;
  } catch (e) {
    console.error("[security] Turnstile check could not be completed:", e.message);
    return true; // never lock real guests out because Cloudflare is unreachable
  }
}

// Returns "bot" (silently ignore), "captcha" (ask to retry the check) or null (looks human).
// Forms send: website (hidden field only bots fill), t (ms the form was open), captcha (Turnstile token).
async function botCheck(body, ip) {
  if (body && body.website) return "bot";
  const t = Number(body && body.t);
  if (Number.isFinite(t) && t > 0 && t < 1500) return "bot"; // filled in faster than a person can type
  if (!(await verifyTurnstile(body && body.captcha, ip))) return "captcha";
  return null;
}

/* ---------------- passwords ---------------- */

const COMMON = new Set([
  "password", "password1", "password123", "12345678", "123456789", "1234567890", "qwerty123", "qwertyuiop",
  "11111111", "00000000", "abc12345", "iloveyou", "welcome1", "admin123", "letmein1", "serenity", "serenity1",
  "serenityplace", "password@1", "p@ssw0rd", "passw0rd", "12341234", "87654321", "nigeria1", "lagos123",
]);

// Rules: at least 10 characters, a letter and a number, not a common password, not the person's name or email.
function passwordProblem(pw, { name = "", email = "" } = {}) {
  const p = String(pw || "");
  if (p.length < 10) return "Use at least 10 characters.";
  if (p.length > 200) return "That password is too long.";
  if (!/[A-Za-z]/.test(p) || !/[0-9]/.test(p)) return "Use at least one letter and one number.";
  const low = p.toLowerCase();
  if (COMMON.has(low) || /^(.)\1+$/.test(p)) return "That password is too easy to guess. Choose another.";
  const bits = [String(email).split("@")[0], ...String(name).split(/\s+/)].map((s) => s.toLowerCase()).filter((s) => s.length >= 3);
  if (bits.some((b) => low.includes(b))) return "Don't use your name or email in your password.";
  return null;
}

const randomToken = (n = 24) => crypto.randomBytes(n).toString("base64url");

module.exports = { headers, rateLimit, botCheck, turnstileSiteKey, passwordProblem, randomToken, CSP };
