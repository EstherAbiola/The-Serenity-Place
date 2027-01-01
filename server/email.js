// Transactional email through GoDaddy Node.js Hosting's built-in email gateway.
// The gateway runs inside the hosting container, so no SMTP settings or API keys are needed.
// Locally (no gateway) sends are logged as "skipped". Emails never block or break a request.

const db = require("./db");

/* ---- GoDaddy's sendEmail() helper (JavaScript variant of the platform's reference helper) ---- */
const EMAIL_GATEWAY_URL = "http://127.0.0.1:2525/api/email/send";
const REQUEST_TIMEOUT_MS = 30_000;

async function sendEmail(input) {
  const payload = buildPayload(input);
  let response;
  let body;
  try {
    response = await fetch(EMAIL_GATEWAY_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    body = await parseBody(response);
  } catch (err) {
    throw new Error(`email gateway unreachable: ${describeError(err)}`);
  }
  if (!response.ok || !body.success) {
    const detail = body.error ?? `HTTP ${response.status}`;
    const idSuffix = body.messageId ? ` (messageId=${body.messageId})` : "";
    throw new Error(`email send failed: ${detail}${idSuffix}`);
  }
  if (!body.messageId) throw new Error("email send succeeded but gateway returned no messageId");
  return { messageId: body.messageId };
}

function buildPayload(input) {
  const payload = { to: toArray(input.to), subject: input.subject };
  const cc = toArray(input.cc);
  if (cc.length > 0) payload.cc = cc;
  const bcc = toArray(input.bcc);
  if (bcc.length > 0) payload.bcc = bcc;
  if (input.text) payload.text = input.text;
  if (input.html) payload.html = input.html;
  if (input.replyTo) payload.replyTo = input.replyTo;
  if (input.from) payload.from = input.from;
  if (input.attachments && input.attachments.length > 0) payload.attachments = input.attachments.map(encodeAttachment);
  return payload;
}
function toArray(value) {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}
function encodeAttachment(att) {
  const out = { filename: att.filename, content: Buffer.from(att.content).toString("base64") };
  if (att.contentType) out.contentType = att.contentType;
  return out;
}
async function parseBody(response) {
  try {
    return await response.json();
  } catch (err) {
    if (isAbortLike(err)) throw err;
    return { success: false, error: `non-JSON response (HTTP ${response.status})` };
  }
}
function isAbortLike(err) {
  return err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
}
function describeError(err) {
  if (err instanceof Error) {
    if (isAbortLike(err)) return `timed out after ${REQUEST_TIMEOUT_MS}ms`;
    return err.message;
  }
  return String(err);
}
/* ---- end of platform helper ---- */

/* ---- Resend (used instead of the GoDaddy gateway when RESEND_API_KEY is set) ---- */
// Until a domain is verified in Resend, it only delivers to the Resend account's own address,
// from onboarding@resend.dev. After verifying a domain, set EMAIL_FROM, e.g. "Serenity Place <bookings@yourdomain.com>".
const RESEND_URL = (process.env.RESEND_API_BASE || "https://api.resend.com") + "/emails";
async function sendWithResend(input) {
  const body = {
    from: process.env.EMAIL_FROM || "Serenity Place <onboarding@resend.dev>",
    to: toArray(input.to),
    subject: input.subject,
  };
  if (input.html) body.html = input.html;
  if (input.text) body.text = input.text;
  const replyTo = input.replyTo || process.env.EMAIL_REPLY_TO;
  if (replyTo) body.reply_to = replyTo;
  let res, data = {};
  try {
    res = await fetch(RESEND_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    try { data = await res.json(); } catch { /* ignore */ }
  } catch (err) {
    throw new Error(`resend unreachable: ${describeError(err)}`);
  }
  if (!res.ok || !data.id) throw new Error(`resend send failed: ${data.message || "HTTP " + res.status}`);
  return { messageId: data.id };
}
const provider = () => (process.env.RESEND_API_KEY ? "resend" : "godaddy");

const BRAND = "Serenity Place Residences";
// Shown wherever a price is quoted: prices can be reviewed upward before the stay.
const PRICE_NOTE = "Please note: prices may be reviewed upward before your stay, for example for peak periods. If the price for your dates goes up, we'll email you the new price and the difference to pay.";
const money = (n) => "₦" + Number(n || 0).toLocaleString("en-NG");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtDate = (iso) => new Date(iso + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
const isEmail = (s) => typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);

// Business contact details shown in emails (placeholders until provided).
const CONTACT = {
  phone: process.env.CONTACT_PHONE || "+234 [000 000 0000]",
  address: process.env.CONTACT_ADDRESS || "[Full address to be added]",
};

function layout(title, bodyHtml) {
  return `<!DOCTYPE html><html><body style="margin:0;background:#faf7f0;font-family:Arial,Helvetica,sans-serif;color:#26301b">
  <div style="max-width:560px;margin:0 auto;padding:24px 16px">
    <div style="background:#344323;color:#f3efe2;border-radius:14px 14px 0 0;padding:18px 22px">
      <div style="font-size:18px;letter-spacing:2px;font-weight:bold">SERENITY PLACE</div>
      <div style="font-size:11px;letter-spacing:4px;color:#e9784d">RESIDENCES</div>
    </div>
    <div style="background:#ffffff;border-radius:0 0 14px 14px;padding:22px;border:1px solid #e2dccd;border-top:0">
      <h2 style="margin:0 0 12px;font-size:20px;color:#344323">${esc(title)}</h2>
      ${bodyHtml}
      <p style="margin-top:22px;font-size:13px;color:#6b7262">${esc(BRAND)} · ${esc(CONTACT.address)} · ${esc(CONTACT.phone)}<br><i>Pristine Living. Peaceful Stays. · Ìtura àti Àlàáfíà.</i></p>
    </div>
  </div></body></html>`;
}
const row = (k, v) => `<tr><td style="padding:6px 0;color:#6b7262;font-size:14px">${esc(k)}</td><td style="padding:6px 0;font-size:14px;text-align:right"><b>${v}</b></td></tr>`;
const table = (rows) => `<table style="width:100%;border-collapse:collapse;border-top:1px solid #e2dccd">${rows.join("")}</table>`;

async function log(kind, to, subject, status, error) {
  try {
    await db.query("INSERT INTO email_log (kind, to_addr, subject, status, error) VALUES ($1,$2,$3,$4,$5)", [kind, to, subject, status, error ? String(error).slice(0, 500) : null]);
  } catch { /* logging must never break anything */ }
}

// Send without ever throwing; outcome goes to email_log and the server log.
function sendSafe(kind, { to, subject, html, text }) {
  if (!isEmail(to)) return;
  (async () => {
    try {
      if (provider() === "resend") await sendWithResend({ to, subject, html, text });
      else await sendEmail({ to, subject, html, text });
      await log(kind, to, subject, "sent");
    } catch (e) {
      const unreachable = provider() === "godaddy" && /unreachable/.test(e.message);
      if (!unreachable) console.error(`[email] ${kind} to ${to} failed: ${e.message}`);
      await log(kind, to, subject, unreachable ? "skipped" : "failed", e.message);
    }
  })();
}

// Optional: where to send staff notifications (new bookings, applications). Leave unset to skip.
const notifyAddress = () => (isEmail(process.env.NOTIFY_EMAIL) ? process.env.NOTIFY_EMAIL : null);

/* ---------------- messages ---------------- */

function bookingConfirmation(b) {
  if (!b || !b.guest || !isEmail(b.guest.email)) return;
  const paid = (b.payments || []).reduce((s, p) => s + Number(p.amount), 0);
  const beds = (b.allocation || []).map((a) => `${a.room} ${a.bed}`).join(", ");
  const subject = `Your reservation ${b.ref} at Serenity Place`;
  const html = layout(`Your reservation is confirmed, ${b.guest.name.split(" ")[0]}`, `
    <p style="font-size:15px">Thank you for choosing Serenity Place. Please keep this email and bring a valid photo ID when you arrive.</p>
    <p style="font-size:22px;letter-spacing:3px;background:#f2ecdf;display:inline-block;padding:8px 16px;border-radius:8px;color:#344323"><b>${esc(b.ref)}</b></p>
    ${table([
      row("Room", esc(b.room_type.name)),
      row("Beds", `${b.beds}${beds ? " (" + esc(beds) + ")" : ""}`),
      row("Check-in", `${fmtDate(b.checkin)}, from 2:00 PM`),
      row("Check-out", `${fmtDate(b.checkout)}, by 12:00 noon`),
      row("Nights", b.nights),
      row("Total", money(b.amount)),
      row(paid >= b.amount ? "Paid" : "To pay on arrival", paid >= b.amount ? money(paid) : money(b.amount - paid) + " (cash, POS or transfer)"),
    ])}
    <p style="font-size:12.5px;color:#6b7262;margin-top:14px">${esc(PRICE_NOTE)}</p>`);
  const text = `${PRICE_NOTE}\n\nReservation ${b.ref}\n${b.room_type.name}, ${b.beds} bed(s)\nCheck-in ${b.checkin} from 2pm, check-out ${b.checkout} by noon\nTotal ${money(b.amount)}${paid >= b.amount ? " (paid)" : " to pay on arrival"}\nBring a valid photo ID.`;
  sendSafe("booking_confirmation", { to: b.guest.email, subject, html, text });
  const staff = notifyAddress();
  if (staff) sendSafe("booking_alert", { to: staff, subject: `New reservation ${b.ref}: ${b.guest.name}`, html: layout("New reservation", table([row("Guest", esc(b.guest.name)), row("Phone", esc(b.guest.phone)), row("Stay", `${fmtDate(b.checkin)} → ${fmtDate(b.checkout)}`), row("Beds", `${b.beds} · ${esc(b.room_type.name)}`), row("Amount", money(b.amount))])) });
}

function paymentReceipt(b, payment) {
  if (!b || !b.guest || !isEmail(b.guest.email)) return;
  const METHOD = { cash: "Cash", pos: "POS", transfer: "Bank transfer" };
  const subject = `Payment receipt for ${b.ref}`;
  const html = layout("Payment received, thank you", `
    ${table([
      row("Booking", esc(b.ref)),
      row("Guest", esc(b.guest.name)),
      row("Stay", `${fmtDate(b.checkin)} → ${fmtDate(b.checkout)}`),
      row("Room", `${esc(b.room_type.name)} · ${b.beds} bed${b.beds > 1 ? "s" : ""}`),
      row("Amount paid", money(payment.amount)),
      row("Method", esc(METHOD[payment.method] || payment.method)),
      payment.reference ? row("Reference", esc(payment.reference)) : "",
      row("Date", new Date().toLocaleString("en-GB", { timeZone: "Africa/Lagos" })),
    ])}`);
  sendSafe("payment_receipt", { to: b.guest.email, subject, html, text: `Payment of ${money(payment.amount)} received for ${b.ref}.` });
}

function applicationReceived(a) {
  if (isEmail(a.email)) {
    sendSafe("application_received", {
      to: a.email,
      subject: `We received your application: ${a.role}`,
      html: layout(`Thank you, ${a.name.split(" ")[0]}`, `<p style="font-size:15px">We've received your application for <b>${esc(a.role)}</b> at Serenity Place Residences. If you're shortlisted, we'll contact you on ${esc(a.phone)}.</p>`),
      text: `We've received your application for ${a.role}. If you're shortlisted, we'll contact you on ${a.phone}.`,
    });
  }
  const staff = notifyAddress();
  if (staff) sendSafe("application_alert", { to: staff, subject: `New job application: ${a.role} — ${a.name}`, html: layout("New job application", table([row("Role", esc(a.role)), row("Name", esc(a.name)), row("Phone", esc(a.phone)), row("Location", esc(a.location || "—"))])) });
}

function payslip(p) {
  if (!isEmail(p.email)) return;
  const net = p.base - p.deductions + p.bonus;
  sendSafe("payslip", {
    to: p.email,
    subject: `Payslip for ${p.month_label}`,
    html: layout(`Payslip · ${p.month_label}`, `
      <p style="font-size:15px">Hello ${esc(p.name.split(" ")[0])}, your salary for ${esc(p.month_label)} has been paid.</p>
      ${table([
        row("Basic salary", money(p.base)),
        row("Deductions", p.deductions ? "−" + money(p.deductions) : money(0)),
        row("Bonus", money(p.bonus)),
        row("Net paid", money(net)),
        row("Method", esc(p.method || "")),
        p.reference ? row("Reference", esc(p.reference)) : "",
        p.note ? row("Note", esc(p.note)) : "",
      ])}`),
    text: `Payslip ${p.month_label}: basic ${money(p.base)}, deductions ${money(p.deductions)}, bonus ${money(p.bonus)}, net ${money(net)}.`,
  });
}

function extraPayment(x) {
  if (!isEmail(x.email)) return;
  sendSafe("extra_payment", {
    to: x.email,
    subject: `${x.kind_label} paid: ${money(x.amount)}`,
    html: layout(`${x.kind_label} paid`, `
      <p style="font-size:15px">Hello ${esc(x.name.split(" ")[0])}, well done. This payment has been made to you.</p>
      ${table([
        row("Type", esc(x.kind_label)),
        x.period ? row("Period", esc(x.period)) : "",
        row("For", esc(x.reason)),
        row("Amount", money(x.amount)),
        row("Method", esc(x.method_label || "")),
        x.reference ? row("Reference", esc(x.reference)) : "",
      ])}`),
    text: `${x.kind_label} of ${money(x.amount)} paid: ${x.reason}.`,
  });
}


function loginLocked(user, ip) {
  const staff = notifyAddress();
  if (!staff) return;
  sendSafe("login_locked", {
    to: staff,
    subject: `Security: ${user.name}'s login was locked`,
    html: layout("A staff login was locked", `<p style="font-size:15px">Someone entered the wrong password 5 times in a row for <b>${esc(user.name)}</b> (${esc(user.email)}). The login is locked for 15 minutes.</p>
      <p style="font-size:14px;color:#6b7262">If this wasn't ${esc(user.name.split(" ")[0])}, reset their password in the staff portal (Team tab). Device address: ${esc(ip || "unknown")}.</p>`),
    text: `${user.name}'s login was locked after 5 wrong passwords. If this wasn't them, reset their password in the staff portal.`,
  });
}

function enquiryReceived(q, kind = "contact") {
  if (isEmail(q.email)) {
    sendSafe("enquiry_received", {
      to: q.email,
      subject: "We received your message",
      html: layout(`Thank you, ${q.name.split(" ")[0]}`, `<p style="font-size:15px">We've received your message and will get back to you soon${q.phone ? ` on ${esc(q.phone)} or by email` : ""}.</p>
        <p style="font-size:14px;color:#6b7262;border-left:3px solid #e2dccd;padding-left:10px">${esc(q.message).replace(/\n/g, "<br>")}</p>`),
      text: `We've received your message and will get back to you soon.`,
    });
  }
  const staff = notifyAddress();
  if (staff) sendSafe("enquiry_alert", { to: staff, subject: `${kind === "group" ? "Group booking request" : "Website enquiry"} from ${q.name}`, html: layout("New website enquiry", table([row("Name", esc(q.name)), row("Phone", esc(q.phone || "—")), row("Email", esc(q.email || "—"))]) + `<p style="font-size:14px">${esc(q.message).replace(/\n/g, "<br>")}</p>`) });
}

function waitlistWelcome(w, unsubscribeUrl) {
  sendSafe("waitlist_welcome", {
    to: w.email,
    subject: "You're on the Serenity Place list",
    html: layout(`You're on the list${w.name ? ", " + w.name.split(" ")[0] : ""}`, `<p style="font-size:15px">Thank you for your interest in Serenity Place Residences. We'll email you when we open and when new rooms become available to book.</p>
      <p style="font-size:12px;color:#6b7262">Changed your mind? <a href="${esc(unsubscribeUrl)}" style="color:#5a7037">Remove me from this list</a>.</p>`),
    text: `You're on the Serenity Place list. We'll email you when we open. To be removed: ${unsubscribeUrl}`,
  });
}

// Formal notice that a booking's price has been reviewed upward.
function priceReview(b, { oldAmount, newAmount, paid, note }) {
  if (!b || !isEmail(b.guest.email)) return false;
  const diff = newAmount - oldAmount;
  const balance = Math.max(0, newAmount - paid);
  sendSafe("price_review", {
    to: b.guest.email,
    subject: `Price update for your reservation ${b.ref}`,
    html: layout(`Dear ${b.guest.name.split(" ")[0]}, a price update for your stay`, `
      <p style="font-size:15px">As mentioned when you booked, our prices may be reviewed upward before a stay. The price for your dates has been updated${note ? ": " + esc(note) : "."}</p>
      ${table([
        row("Booking", esc(b.ref)),
        row("Stay", `${fmtDate(b.checkin)} → ${fmtDate(b.checkout)} · ${b.beds} bed${b.beds > 1 ? "s" : ""}`),
        row("Previous price", money(oldAmount)),
        row("New price", money(newAmount)),
        row("Difference", money(diff)),
        row("Already paid", money(paid)),
        row("Balance to pay", money(balance)),
      ])}
      <p style="font-size:14px;margin-top:14px">Please pay the balance before or on arrival. If you have any questions, reply to this email or call us on ${esc(CONTACT.phone)}.</p>`),
    text: `Price update for ${b.ref}: previous ${money(oldAmount)}, new ${money(newAmount)}, difference ${money(diff)}, balance to pay ${money(balance)}.${note ? " " + note : ""}`,
  });
  return true;
}

// Formal notice of peak periods and their prices.
function peakNotice(to, name, peaks, note, unsubscribeUrl) {
  if (!isEmail(to)) return false;
  const rows = peaks.map((p) => `<tr><td style="padding:8px 0;border-bottom:1px solid #e2dccd;font-size:14px"><b>${esc(p.name)}</b><br><span style="color:#6b7262">${fmtDate(p.start_date)} to ${fmtDate(p.end_date)}</span></td>
    <td style="padding:8px 0;border-bottom:1px solid #e2dccd;font-size:14px;text-align:right">${p.prices.map((x) => `${esc(x.name)}: <b>${money(x.price)}</b>`).join("<br>")}</td></tr>`).join("");
  sendSafe("peak_notice", {
    to,
    subject: "Peak period prices at Serenity Place",
    html: layout(`${name ? "Dear " + esc(name.split(" ")[0]) + ", our" : "Our"} peak periods`, `
      <p style="font-size:15px">We'd like to let you know our peak periods ahead of time. During these dates, the following prices per bed per night apply:</p>
      <table style="width:100%;border-collapse:collapse">${rows}</table>
      ${note ? `<p style="font-size:14px;margin-top:12px">${esc(note)}</p>` : ""}
      <p style="font-size:13px;color:#6b7262;margin-top:12px">${esc(PRICE_NOTE)}</p>
      ${unsubscribeUrl ? `<p style="font-size:12px;color:#6b7262">Don't want these emails? <a href="${esc(unsubscribeUrl)}" style="color:#5a7037">Remove me from this list</a>.</p>` : ""}`),
    text: `Our peak periods: ${peaks.map((p) => `${p.name} (${p.start_date} to ${p.end_date})`).join("; ")}. ${PRICE_NOTE}`,
  });
  return true;
}

function reviewRequest(b, url) {
  if (!b || !isEmail(b.guest.email)) return;
  sendSafe("review_request", {
    to: b.guest.email,
    subject: "How was your stay at Serenity Place?",
    html: layout(`Thank you for staying with us, ${b.guest.name.split(" ")[0]}`, `
      <p style="font-size:15px">We hope you had a peaceful stay. Would you take a minute to tell us how it went? Your review helps other guests and helps us improve.</p>
      <p style="margin:18px 0"><a href="${esc(url)}" style="background:#5a7037;color:#fff;text-decoration:none;padding:12px 22px;border-radius:999px;font-weight:bold;display:inline-block">Review your stay</a></p>
      <p style="font-size:12px;color:#6b7262">This link is just for your booking ${esc(b.ref)}.</p>`),
    text: `Thank you for staying with us. Review your stay: ${url}`,
  });
}

module.exports = { reviewRequest, PRICE_NOTE, priceReview, peakNotice, loginLocked, enquiryReceived, waitlistWelcome, provider, sendEmail, sendSafe, bookingConfirmation, paymentReceipt, applicationReceived, payslip, extraPayment };
