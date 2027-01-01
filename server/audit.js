// Activity log: who did what, and when. Every change made in the staff portal is recorded
// automatically, plus logins, failed logins and downloads of sensitive files.
const db = require("./db");

// Plain-English names for routes. The first pattern that matches wins.
const LABELS = [
  [/^POST \/auth\/password$/, "Changed own password"],
  [/^POST \/auth\/setup$/, "Created the owner account"],
  [/^POST \/staff\/bookings$/, "Made a walk-in booking"],
  [/^POST \/staff\/bookings\/([^/]+)\/payment$/, "Recorded a payment for $1"],
  [/^POST \/staff\/bookings\/([^/]+)\/checkin$/, "Checked in $1"],
  [/^POST \/staff\/bookings\/([^/]+)\/checkout$/, "Checked out $1"],
  [/^POST \/staff\/bookings\/([^/]+)\/no-show$/, "Marked $1 as a no-show"],
  [/^POST \/staff\/bookings\/([^/]+)\/cancel$/, "Cancelled $1"],
  [/^POST \/staff\/team$/, "Added a team member"],
  [/^POST \/staff\/team\/(\d+)\/password$/, "Reset a team member's password (user #$1)"],
  [/^POST \/staff\/team\/(\d+)\/active$/, "Changed a team member's access (user #$1)"],
  [/^POST \/staff\/team\/(\d+)\/unlock$/, "Unlocked a team member's login (user #$1)"],
  [/^POST \/staff\/team\/(\d+)\/logout$/, "Logged a team member out of all devices (user #$1)"],
  [/^POST \/owner\/settings\/general$/, "Changed general settings"],
  [/^POST \/owner\/room-types\/(.+)$/, "Changed price or details for $1"],
  [/^POST \/owner\/peaks\/(\d+)\/delete$/, "Deleted a peak period"],
  [/^POST \/owner\/peaks/, "Changed peak periods"],
  [/^POST \/owner\/rooms/, "Changed rooms or walk-in reserve"],
  [/^POST \/owner\/beds/, "Changed a bed"],
  [/^POST \/owner\/statement\/target$/, "Set a revenue target"],
  [/^POST \/owner\/price-review\/apply$/, "Applied a price review and emailed guests"],
  [/^POST \/owner\/peak-notice$/, "Emailed guests the peak period prices"],
  [/^POST \/owner\/settings\/security$/, "Changed booking limits or privacy settings"],
  [/^GET \/owner\/export\/(.+)$/, "Downloaded $1"],
  [/^GET \/owner\/backup/, "Downloaded a full data backup"],
  [/^GET \/owner\/activity\.csv$/, "Downloaded the activity log"],
  [/^POST \/expenses\/(\d+)\/approve$/, "Approved expense #$1"],
  [/^POST \/expenses\/(\d+)\/reject$/, "Rejected expense #$1"],
  [/^POST \/expenses$/, "Logged an expense"],
  [/^GET \/expenses\/export\.csv$/, "Downloaded expenses"],
  [/^POST \/team\/clock-in$/, "Clocked in"],
  [/^POST \/team\/clock-out$/, "Clocked out"],
  [/^POST \/team\/shifts\/(\d+)\/delete$/, "Removed a shift from the rota"],
  [/^POST \/team\/(shifts|rota\/copy)$/, "Changed the rota"],
  [/^POST \/team\/targets$/, "Set staff targets"],
  [/^GET \/team\/pay-details$/, "Viewed staff bank details"],
  [/^POST \/team\/pay-details\/(\d+)$/, "Changed bank details or salary (user #$1)"],
  [/^POST \/team\/payroll\/prepare$/, "Prepared payroll"],
  [/^POST \/team\/payroll\/(\d+)\/adjust$/, "Adjusted a payslip (#$1)"],
  [/^POST \/team\/payroll\/(\d+)\/pay$/, "Marked a salary as paid (#$1)"],
  [/^GET \/team\/payroll\/(\d+)\/receipt$/, "Viewed a salary receipt (#$1)"],
  [/^GET \/team\/(payroll|extras|attendance)\.csv$/, "Downloaded $1"],
  [/^POST \/team\/extras$/, "Proposed a bonus or extra payment"],
  [/^POST \/team\/extras\/(\d+)\/approve$/, "Approved extra payment #$1"],
  [/^POST \/team\/extras\/(\d+)\/reject$/, "Rejected extra payment #$1"],
  [/^POST \/team\/extras\/(\d+)\/pay$/, "Marked extra payment #$1 as paid"],
  [/^POST \/team\/birthday/, "Saved a birthday"],
  [/^POST \/team\/birthdays\/(\d+)\/wish$/, "Sent a birthday wish"],
  [/^POST \/team\/settings$/, "Changed shift and clock-in settings"],
  [/^GET \/careers\/applications\/(\d+)\/cv$/, "Opened a CV (application #$1)"],
  [/^POST \/careers\/applications\/(\d+)\/status$/, "Changed an application's status (#$1)"],
  [/^POST \/careers\/admin\/jobs/, "Changed job openings"],
  [/^GET \/expenses\/(\d+)\/(receipt|work-doc)$/, "Opened the $2 for expense #$1"],
  [/^POST \/hr\/documents\/(\d+)\/archive$/, "Archived staff document #$1"],
  [/^POST \/hr\/documents\/(\d+)\/restore$/, "Restored staff document #$1"],
  [/^POST \/hr\/documents/, "Uploaded or changed a staff document"],
  [/^GET \/hr\/documents\/(\d+)\/file$/, "Opened staff document #$1"],
  [/^POST \/inbox\/enquiries\/(\d+)/, "Updated website enquiry #$1"],
  [/^POST \/inbox\/waitlist\/(\d+)\/delete$/, "Removed someone from the waitlist (#$1)"],
  [/^GET \/inbox\/waitlist\.csv$/, "Downloaded the waitlist"],
  [/^POST \/inbox\/reviews\/(\d+)$/, "Approved, hid or replied to guest review #$1"],
];

// GET requests worth recording (downloads and sensitive views). Everything else logged is a change.
const SENSITIVE_GET = /^\/(owner\/export|owner\/backup|owner\/activity\.csv|expenses\/export|expenses\/\d+\/(receipt|work-doc)|team\/pay-details$|team\/payroll\/\d+\/receipt|team\/[a-z]+\.csv|careers\/applications\/\d+\/cv|hr\/documents\/\d+\/file|inbox\/waitlist\.csv)/;

function describe(method, path) {
  const key = `${method} ${path}`;
  for (const [re, label] of LABELS) {
    const m = re.exec(key);
    if (m) return label.replace(/\$(\d)/g, (_, i) => decodeURIComponent(m[Number(i)] || ""));
  }
  return `${method === "GET" ? "Viewed" : "Changed"} ${path}`;
}

async function record({ userId = null, userName = null, action, detail = null, ip = null, outcome = "ok" }) {
  try {
    await db.query(
      "INSERT INTO audit_log (user_id, user_name, action, detail, ip, outcome) VALUES ($1,$2,$3,$4,$5,$6)",
      [userId, userName, String(action).slice(0, 200), detail ? String(detail).slice(0, 500) : null, ip ? String(ip).slice(0, 64) : null, outcome]
    );
  } catch (e) {
    console.error("[audit] could not record:", e.message);
  }
}

// Express middleware for /api: records the request once it has finished.
function middleware(req, res, next) {
  const path = req.path;
  const interesting = req.method !== "GET" ? !/^\/(auth\/(login|logout)|track|enquiry|waitlist|bookings|careers\/apply|reviews)$/.test(path) : SENSITIVE_GET.test(path);
  if (!interesting) return next();
  res.on("finish", () => {
    if (!req.user && req.method === "GET") return;
    const outcome = res.statusCode < 400 ? "ok" : res.statusCode === 401 || res.statusCode === 403 ? "denied" : "failed";
    if (!req.user && outcome !== "denied") return;
    const label = describe(req.method, path);
    const action = outcome === "ok" ? label : `${outcome === "denied" ? "Blocked" : "Didn't go through"}: ${label.charAt(0).toLowerCase()}${label.slice(1)}`;
    record({ userId: req.user?.id, userName: req.user?.name, action, ip: req.ip, outcome, detail: outcome === "ok" ? null : `HTTP ${res.statusCode}` });
  });
  next();
}

module.exports = { record, middleware, describe };
