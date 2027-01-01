// Login for owner, manager and staff, using a signed session cookie.
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const db = require("./db");
const audit = require("./audit");
const { passwordProblem } = require("./security");
const email_ = require("./email");

const COOKIE = "sp_session";
const MAX_AGE_HOURS = 12;

let SECRET = process.env.SESSION_SECRET;
if (!SECRET) {
  SECRET = crypto.randomBytes(32).toString("hex");
  console.log("[auth] Using a temporary login key; staff will need to log in again after each restart.");
}

function sign(data) {
  return crypto.createHmac("sha256", SECRET).update(data).digest("base64url");
}

function makeToken(userId, version = 0) {
  const body = Buffer.from(JSON.stringify({ uid: userId, v: version || 0, exp: Date.now() + MAX_AGE_HOURS * 3600e3 })).toString("base64url");
  return `${body}.${sign(body)}`;
}

function readToken(token) {
  if (!token || !token.includes(".")) return null;
  const [body, sig] = token.split(".");
  const expected = sign(body);
  if (!sig || sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const data = JSON.parse(Buffer.from(body, "base64url").toString());
    return data.exp > Date.now() ? data : null;
  } catch {
    return null;
  }
}

function parseCookies(header = "") {
  const out = {};
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function setCookie(res, value, maxAgeSec) {
  const secure = process.env.NODE_ENV === "production" || process.env.COOKIE_SECURE === "1";
  res.setHeader(
    "Set-Cookie",
    `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure ? "; Secure" : ""}`
  );
}

const LOCK_AFTER = 5;          // wrong passwords in a row
const LOCK_MINUTES = 15;

async function login(req, res) {
  const email = String(req.body?.email || "").trim().toLowerCase().slice(0, 160);
  const password = String(req.body?.password || "").slice(0, 200);
  const { rows } = await db.query("SELECT * FROM users WHERE email = $1 AND active = TRUE", [email]);
  const user = rows[0];
  if (user && user.locked_until && new Date(user.locked_until) > new Date()) {
    const mins = Math.max(1, Math.ceil((new Date(user.locked_until) - Date.now()) / 60e3));
    await audit.record({ userId: user.id, userName: user.name, action: "Login blocked: account locked", ip: req.ip, outcome: "denied" });
    return res.status(423).json({ error: `This login is locked for ${mins} more minute${mins === 1 ? "" : "s"} after too many wrong passwords. Try again later, or ask the owner to unlock it.`, code: "locked" });
  }
  const ok = user && (await bcrypt.compare(password, user.password_hash));
  if (!ok) {
    if (user) {
      const fails = (Number(user.failed_logins) || 0) + 1;
      const lock = fails >= LOCK_AFTER;
      await db.query("UPDATE users SET failed_logins = $2, locked_until = $3 WHERE id = $1",
        [user.id, lock ? 0 : fails, lock ? new Date(Date.now() + LOCK_MINUTES * 60e3) : null]);
      await audit.record({ userId: user.id, userName: user.name, action: lock ? `Login locked for ${LOCK_MINUTES} minutes after ${LOCK_AFTER} wrong passwords` : "Wrong password", ip: req.ip, outcome: "denied" });
      if (lock) email_.loginLocked(user, req.ip);
    } else {
      await audit.record({ action: "Login attempt with unknown email", detail: email, ip: req.ip, outcome: "denied" });
    }
    return res.status(401).json({ error: "Incorrect email or password." });
  }
  await db.query("UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = NOW() WHERE id = $1", [user.id]);
  await audit.record({ userId: user.id, userName: user.name, action: "Logged in", ip: req.ip });
  setCookie(res, makeToken(user.id, user.token_version), MAX_AGE_HOURS * 3600);
  res.json({ user: { id: user.id, name: user.name, email: user.email, role: user.role } });
}

function logout(req, res) {
  if (req.user) audit.record({ userId: req.user.id, userName: req.user.name, action: "Logged out", ip: req.ip });
  setCookie(res, "", 0);
  res.json({ ok: true });
}

// Middleware: attach req.user if logged in.
async function loadUser(req, res, next) {
  const data = readToken(parseCookies(req.headers.cookie)[COOKIE]);
  if (data) {
    const { rows } = await db.query("SELECT id, name, email, role, token_version FROM users WHERE id = $1 AND active = TRUE", [data.uid]);
    const u = rows[0];
    // A password change or reset bumps token_version, which logs that person out everywhere else.
    if (u && (Number(u.token_version) || 0) === (Number(data.v) || 0)) req.user = { id: u.id, name: u.name, email: u.email, role: u.role };
  }
  next();
}

// Middleware factory: only allow the given roles.
function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: "Please log in." });
    if (roles.length && !roles.includes(req.user.role)) return res.status(403).json({ error: "You don't have access to this." });
    next();
  };
}

// Anyone logged in can change their own password.
async function changePassword(req, res) {
  const current = String(req.body?.current_password || "");
  const next = String(req.body?.new_password || "");
  const problem = passwordProblem(next, req.user);
  if (problem) return res.status(400).json({ error: problem });
  const { rows } = await db.query("SELECT password_hash FROM users WHERE id = $1", [req.user.id]);
  if (!rows[0] || !(await bcrypt.compare(current, rows[0].password_hash))) return res.status(403).json({ error: "Your current password is not correct." });
  if (current === next) return res.status(400).json({ error: "Choose a password different from your current one." });
  const { rows: v } = await db.query(
    "UPDATE users SET password_hash = $2, token_version = COALESCE(token_version, 0) + 1 WHERE id = $1 RETURNING token_version",
    [req.user.id, await bcrypt.hash(next, 10)]
  );
  // Stay logged in on this device; every other device is logged out.
  setCookie(res, makeToken(req.user.id, v[0].token_version), MAX_AGE_HOURS * 3600);
  res.json({ ok: true });
}

// ---- First-run owner setup (no secrets needed) ----
// If no owner account exists, a one-time setup code is printed to the server logs
// (GoDaddy → Runtime Logs). Only someone who can see the logs can create the owner login.
let setupCode = null;

async function prepareOwnerSetup() {
  const { rows } = await db.query("SELECT COUNT(*)::int AS n FROM users WHERE role = 'owner'");
  if (Number(rows[0].n) > 0) { setupCode = null; return; }
  const raw = crypto.randomBytes(4).toString("hex").toUpperCase();
  setupCode = raw.slice(0, 4) + "-" + raw.slice(4);
  console.error(`[setup] No owner account yet. Open /staff and use this one-time setup code: ${setupCode}`);
}

async function setupStatus(req, res) {
  res.json({ needs_setup: Boolean(setupCode) });
}

async function setupOwner(req, res) {
  if (!setupCode) return res.status(409).json({ error: "The owner account is already set up. Please log in." });
  const code = String(req.body?.code || "").trim().toUpperCase();
  const ok = code.length === setupCode.length && crypto.timingSafeEqual(Buffer.from(code), Buffer.from(setupCode));
  if (!ok) await audit.record({ action: "Wrong owner setup code", ip: req.ip, outcome: "denied" });
  if (!ok) return res.status(403).json({ error: "That setup code is not correct. Copy it from GoDaddy → Runtime Logs." });
  const name = String(req.body?.name || "").trim().slice(0, 100);
  const email = String(req.body?.email || "").trim().toLowerCase().slice(0, 160);
  const password = String(req.body?.password || "");
  if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: "Enter your name and a valid email." });
  const problem = passwordProblem(password, { name, email });
  if (problem) return res.status(400).json({ error: problem });
  const hash = await bcrypt.hash(password, 10);
  const { rows } = await db.query("INSERT INTO users (name, email, password_hash, role) VALUES ($1,$2,$3,'owner') RETURNING id, name, email, role", [name, email, hash]);
  setupCode = null;
  console.error(`[setup] Owner account created for ${email}.`);
  await audit.record({ userId: rows[0].id, userName: rows[0].name, action: "Created the owner account", ip: req.ip });
  setCookie(res, makeToken(rows[0].id), MAX_AGE_HOURS * 3600);
  res.status(201).json({ user: rows[0] });
}

module.exports = { makeToken, setCookie, MAX_AGE_HOURS, login, logout, loadUser, requireRole, prepareOwnerSetup, setupStatus, setupOwner, changePassword };
