// Database connection, schema setup and placeholder seed data.
//
// - With DATABASE_URL set (e.g. a Supabase or Neon Postgres URL), data is stored there permanently.
// - Without it, the app runs on a temporary in-memory database so previews still work.
//   That data is lost whenever the app restarts or redeploys.

const fs = require("fs");
const path = require("path");
const bcrypt = require("bcryptjs");

let pool;
let persistent = false;

function toISODate(v) {
  if (v == null) return v;
  if (v instanceof Date) {
    const y = v.getFullYear(), m = String(v.getMonth() + 1).padStart(2, "0"), d = String(v.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  return String(v).slice(0, 10);
}

// Accept the connection string even if it was pasted with quotes, a "DATABASE_URL=" prefix,
// or as Neon's "psql '...'" snippet.
function cleanDatabaseUrl(raw) {
  let v = String(raw || "").trim();
  v = v.replace(/^DATABASE_URL\s*=\s*/i, "").replace(/^psql\s+/i, "").trim();
  v = v.replace(/^['"]+|['"]+$/g, "").trim();
  return v;
}

function describe(u) {
  return `host=${u.hostname} database=${u.pathname.replace(/^\//, "") || "(none)"} user=${decodeURIComponent(u.username) || "(none)"}`;
}

let ready = false;

function createPool() {
  const raw = process.env.DATABASE_URL;
  const cleaned = cleanDatabaseUrl(raw);
  let u;
  try {
    u = new URL(cleaned);
  } catch {
    throw new Error(
      `DATABASE_URL is not a valid connection string (it starts with "${cleaned.slice(0, 12)}…"). ` +
      "It should look like postgresql://USER:PASSWORD@HOST/DBNAME?sslmode=require"
    );
  }
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new Error(`DATABASE_URL must start with postgresql:// (found "${u.protocol}").`);

  const local = /^(localhost|127\.0\.0\.1)$/.test(u.hostname);
  const driver = process.env.DB_DRIVER || (/neon\.tech$/i.test(u.hostname) ? "neon" : "pg");
  u.searchParams.delete("channel_binding");

  if (driver === "neon") {
    // GoDaddy Node.js Hosting only allows outbound traffic on ports 80/443, so the normal
    // Postgres port (5432) is blocked. Neon's serverless driver talks to the same database
    // over a secure WebSocket on port 443, with the same Pool/transaction API as `pg`.
    const { Pool, neonConfig, types } = require("@neondatabase/serverless");
    neonConfig.webSocketConstructor = require("ws");
    types.setTypeParser(1082, (v) => v); // keep DATE columns as 'YYYY-MM-DD' strings
    u.searchParams.delete("sslmode");
    console.error(`[db] Connecting with Neon serverless driver over port 443: ${describe(u)}`);
    return new Pool({ connectionString: u.toString(), max: 5 });
  }

  const pg = require("pg");
  pg.types.setTypeParser(1082, (v) => v);
  u.searchParams.delete("sslmode");
  const ssl = local ? false : { rejectUnauthorized: process.env.DB_SSL_NO_VERIFY !== "1" };
  console.error(`[db] Connecting with standard Postgres driver: ${describe(u)}`);
  if (!local) console.error("[db] Note: GoDaddy blocks port 5432. Use a Neon connection string (host ending in neon.tech).");
  return new pg.Pool({ connectionString: u.toString(), ssl, max: 5 });
}

function isMysqlUrl() {
  return /^mysql/i.test(cleanDatabaseUrl(process.env.DATABASE_URL));
}

async function connect() {
  if (process.env.DATABASE_URL && isMysqlUrl()) {
    // GoDaddy's managed MySQL is not supported yet: run on the temporary database meanwhile.
    console.error("[db] DATABASE_URL points to MySQL, which this version does not use yet. Using a TEMPORARY in-memory database for now.");
  }
  if (process.env.DATABASE_URL && !isMysqlUrl()) {
    pool = createPool();
    pool.on("error", (err) => console.error("[db] idle client error:", err.message));
    persistent = true;
  } else {
    const { newDb } = require("pg-mem");
    const mem = newDb();
    const { Pool } = mem.adapters.createPg();
    pool = new Pool();
    console.warn("[db] DATABASE_URL not set: using a TEMPORARY in-memory database. Data will be lost on restart.");
  }
  try {
    await migrate();
    await seed();
  } catch (e) {
    try { await pool.end(); } catch { /* ignore */ }
    pool = null;
    throw e;
  }
  ready = true;
  return pool;
}

async function query(text, params) {
  return pool.query(text, params);
}

// Run fn(client) inside a transaction.
async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch { /* ignore */ }
    throw e;
  } finally {
    client.release();
  }
}

async function migrate() {
  const sql = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
  const statements = sql
    .split(/;\s*$/m)
    .map((s) => s.replace(/--.*$/gm, "").trim())
    .filter(Boolean);
  for (const s of statements) await pool.query(s);
  // Columns added after the first release (added only if missing).
  const added = [
    ["users", "birthday", "TEXT"],                         // 'MM-DD'
    ["expenses", "item", "TEXT"],                          // what was fixed/bought, e.g. 'Ceiling fan'
    ["expenses", "work_doc", "TEXT"],                      // completion / work-done document (data URL)
    ["expenses", "work_doc_name", "TEXT"],
    ["expenses", "completion_confirmed", "BOOLEAN"],
    ["expenses", "confirmed_by", "TEXT"],
    ["expenses", "completion_note", "TEXT"],
    ["expenses", "repeat_of", "INTEGER"],                  // earlier expense for the same room + item
    ["expenses", "repeat_reason", "TEXT"],
    ["users", "failed_logins", "INTEGER"],                 // wrong passwords in a row
    ["users", "locked_until", "TIMESTAMPTZ"],              // login locked until this time
    ["users", "token_version", "INTEGER"],                 // bumped to log someone out everywhere
    ["users", "last_login_at", "TIMESTAMPTZ"],
    ["applications", "cv_deleted_at", "TIMESTAMPTZ"],      // (no longer used: CVs are kept)
    ["enquiries", "kind", "TEXT"],                         // 'contact' or 'group'
    ["bookings", "review_token", "TEXT"],                  // secret for the "review your stay" link
  ];
  for (const [table, col, type] of added) {
    try {
      await pool.query(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
    } catch (e) {
      if (!/exist|duplicate/i.test(e.message)) throw e;
    }
  }
}

// Placeholder inventory and prices. Only inserted into an EMPTY database.
const SEED = {
  roomTypes: [
    { id: "dorm8", name: "Shared Dorm · 8 Bed", unit: "bed", base_price: 10000, capacity_label: "1 guest per bed", tag: "Best value", sort_order: 1,
      description: "A clean, secure bunk in a shared room. Ideal for solo travellers, groups and anyone travelling on a budget." },
    { id: "dorm4", name: "Shared Dorm · 4 Bed", unit: "bed", base_price: 15000, capacity_label: "1 guest per bed", tag: "Popular", sort_order: 2,
      description: "A quieter shared room with fewer bunks. Good for small groups or friends travelling together." },
    { id: "private", name: "Private Standard Room", unit: "room", base_price: 30000, capacity_label: "1 guest per bed", tag: "Coming soon", coming_soon: true, sort_order: 3,
      description: "Private rooms with en-suite bathrooms are planned for a later phase." },
    { id: "exec", name: "Executive Room", unit: "room", base_price: 0, capacity_label: "1 guest per bed", tag: "Coming soon", coming_soon: true, sort_order: 4,
      description: "Premium rooms with upgraded finishes are in our next phase." },
  ],
  // name, type, gender, beds, how many beds held back for walk-ins
  rooms: [
    ["Dorm A", "dorm8", "female", 8, 2],
    ["Dorm B", "dorm8", "male", 8, 2],
    ["Dorm C", "dorm8", "female", 8, 2],
    ["Dorm D", "dorm8", "male", 8, 2],
    ["Dorm E", "dorm4", "female", 4, 1],
    ["Dorm F", "dorm4", "male", 4, 1],
  ],
  peaks: [
    { name: "December peak (placeholder dates)", start: "2026-12-18", end: "2027-01-02", rates: { dorm8: 15000, dorm4: 22000 } },
  ],
};

async function seed() {
  const { rows } = await pool.query("SELECT COUNT(*)::int AS n FROM room_types");
  if (Number(rows[0].n) === 0) {
    for (const t of SEED.roomTypes) {
      await pool.query(
        `INSERT INTO room_types (id, name, description, unit, base_price, capacity_label, tag, coming_soon, sort_order)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [t.id, t.name, t.description, t.unit, t.base_price, t.capacity_label, t.tag, !!t.coming_soon, t.sort_order]
      );
    }
    for (const [name, type, gender, count, reserve] of SEED.rooms) {
      const r = await pool.query("INSERT INTO rooms (name, room_type_id, gender) VALUES ($1,$2,$3) RETURNING id", [name, type, gender]);
      const roomId = r.rows[0].id;
      const letter = name.slice(-1);
      for (let i = 1; i <= count; i++) {
        const online = i <= count - reserve;
        await pool.query("INSERT INTO beds (room_id, label, online) VALUES ($1,$2,$3)", [roomId, `${letter}${i}`, online]);
      }
    }
    for (const p of SEED.peaks) {
      const r = await pool.query("INSERT INTO peak_periods (name, start_date, end_date) VALUES ($1,$2,$3) RETURNING id", [p.name, p.start, p.end]);
      for (const [type, price] of Object.entries(p.rates)) {
        await pool.query("INSERT INTO peak_rates (peak_period_id, room_type_id, price) VALUES ($1,$2,$3)", [r.rows[0].id, type, price]);
      }
    }
    console.log("[db] Seeded placeholder rooms, beds and prices.");
  }

  // Placeholder job openings for the careers page (only when there are none yet).
  const jobs = await pool.query("SELECT COUNT(*)::int AS n FROM jobs");
  if (Number(jobs.rows[0].n) === 0) {
    const roles = [
      ["Cleaner / Housekeeper", "Keep rooms, bathrooms and shared areas spotless; change linen between guests.", "[Placeholder] Reliable, neat and able to work shifts."],
      ["Front Desk / Admin Officer", "Welcome guests, check them in and out, take payments and keep records.", "[Placeholder] OND/HND or similar, good with people and a smartphone."],
      ["Security Guard", "Protect guests, staff and property; control access at the gate.", "[Placeholder] Security experience preferred."],
      ["Night Watchman", "Patrol the compound overnight and report anything unusual.", "[Placeholder] Able to work night shifts."],
    ];
    for (let i = 0; i < roles.length; i++) {
      await pool.query("INSERT INTO jobs (title, description, requirements, sort_order) VALUES ($1,$2,$3,$4)", [...roles[i], i]);
    }
  }

  // First owner account, from environment variables (never hard-coded).
  const { OWNER_EMAIL, OWNER_PASSWORD, OWNER_NAME } = process.env;
  if (OWNER_EMAIL && OWNER_PASSWORD) {
    const exists = await pool.query("SELECT id FROM users WHERE email = $1", [OWNER_EMAIL.toLowerCase()]);
    if (exists.rows.length === 0) {
      const hash = await bcrypt.hash(OWNER_PASSWORD, 10);
      await pool.query("INSERT INTO users (name, email, password_hash, role) VALUES ($1,$2,$3,'owner')", [OWNER_NAME || "Owner", OWNER_EMAIL.toLowerCase(), hash]);
      console.log(`[db] Created owner account for ${OWNER_EMAIL}.`);
    }
  }
}

module.exports = { connect, query, tx, toISODate, isPersistent: () => persistent, isReady: () => ready, cleanDatabaseUrl };
