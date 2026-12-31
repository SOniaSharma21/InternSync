import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  SESSION_COOKIE_NAME,
  createSessionToken,
  getSessionSecret,
  hashPassword,
  normalizeEmail,
  parseCookies,
  verifyPassword,
  verifySessionToken,
} from "./auth.js";
import { createMongoStore, getLocalIsoTimestamp } from "./db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const ENV_FILE = path.join(__dirname, ".env");

if (fs.existsSync(ENV_FILE) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(ENV_FILE);
}

const INTERN_CODE_RE = /^[A-Za-z0-9._-]{2,32}$/;
const MENTOR_USERNAME_RE = /^[A-Za-z0-9._-]{3,32}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

function getLocalTodayIso(now = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * Compute whether a log is editable: strictly from 12:00 AM of its log_date
 * until 12:00 AM of the next day.
 */
function getEditWindowForLogDate(logDate, now = new Date()) {
  if (!DATE_RE.test(logDate || "")) {
    return { canEdit: false, remainingEditMs: 0, editExpiresAt: null };
  }
  const [year, month, day] = logDate.split("-").map(Number);
  const startOfDay = new Date(year, month - 1, day, 0, 0, 0, 0);
  const nextMidnight = new Date(year, month - 1, day + 1, 0, 0, 0, 0);
  const nowMs = now.getTime();
  const canEdit = nowMs >= startOfDay.getTime() && nowMs < nextMidnight.getTime();
  return {
    canEdit,
    remainingEditMs: canEdit ? Math.max(0, nextMidnight.getTime() - nowMs) : 0,
    editExpiresAt: getLocalIsoTimestamp(nextMidnight),
  };
}

function formatDisplayTimestamp(isoStr) {
  if (!isoStr) return { dateDisplay: "—", timeDisplay: "—" };
  const dt = new Date(isoStr);
  if (Number.isNaN(dt.getTime())) return { dateDisplay: isoStr, timeDisplay: "" };
  const dateDisplay = dt.toLocaleDateString("en-US", {
    month: "short",
    day: "2-digit",
    year: "numeric",
  });
  const timeDisplay = dt.toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });
  return { dateDisplay, timeDisplay };
}

function formatLogDate(dateStr) {
  if (!dateStr) return "—";
  const parts = dateStr.split("-").map(Number);
  if (parts.length !== 3) return dateStr;
  const dt = new Date(parts[0], parts[1] - 1, parts[2]);
  if (Number.isNaN(dt.getTime())) return dateStr;
  return dt.toLocaleDateString("en-US", {
    month: "short",
    day: "2-digit",
    year: "numeric",
  });
}

function enrichLog(row, now = new Date()) {
  const { dateDisplay, timeDisplay } = formatDisplayTimestamp(row.entered_at);
  const updated = row.updated_at ? formatDisplayTimestamp(row.updated_at) : null;
  const effectiveUpdatedAt = row.updated_at || row.entered_at;
  const effectiveUpdated = formatDisplayTimestamp(effectiveUpdatedAt);
  const { canEdit, remainingEditMs, editExpiresAt } = getEditWindowForLogDate(row.log_date, now);

  return {
    ...row,
    entered_date_display: dateDisplay,
    entered_time_display: timeDisplay,
    updated_date_display: updated ? updated.dateDisplay : null,
    updated_time_display: updated ? updated.timeDisplay : null,
    last_updated_at: effectiveUpdatedAt,
    last_updated_date_display: effectiveUpdated.dateDisplay,
    last_updated_time_display: effectiveUpdated.timeDisplay,
    was_edited: Boolean(row.updated_at),
    log_date_display: formatLogDate(row.log_date),
    has_blocker: Boolean((row.blockages || "").trim()),
    can_edit: canEdit,
    remaining_edit_ms: remainingEditMs,
    edit_expires_at: editExpiresAt,
  };
}

function sendJson(res, statusCode, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function sendRedirect(res, location) {
  res.writeHead(302, { Location: location });
  res.end();
}

function isHttpsRequest(req) {
  return String(req.headers["x-forwarded-proto"] || "").toLowerCase() === "https";
}

function buildCookieHeader(req, token, maxAgeSeconds = 7 * 24 * 60 * 60) {
  const securePart = isHttpsRequest(req) ? "; Secure" : "";
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}${securePart}`;
}

function clearCookieHeader(req) {
  const securePart = isHttpsRequest(req) ? "; Secure" : "";
  return `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${securePart}`;
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
    return req.body;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 1024 * 1024) {
      throw new Error("Payload too large");
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SyntaxError("Request body must be a JSON object");
  }
  return parsed;
}


const INVITE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const MAX_INVITE_USES = 100;

function generateInviteCode() {
  const bytes = crypto.randomBytes(12);
  let raw = "";
  for (const b of bytes) raw += INVITE_ALPHABET[b % INVITE_ALPHABET.length];
  return `INV-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

function normalizeInviteCode(value) {
  if (typeof value !== "string") return "";
  return value.trim().toUpperCase().replace(/\s+/g, "");
}

/**
 * Mentor sign-up gate. Fails closed: when no invite code is configured, nobody can sign up.
 * Returns null when the supplied code is valid, otherwise an { status, error } object.
 * Codes are compared as SHA-256 digests with timingSafeEqual so length is not leaked.
 */
function checkInviteCode(role, provided, required) {
  const configured = String(required || "").trim();
  if (!configured) {
    return {
      status: 403,
      error: `${role} sign-up is closed. Ask an administrator for an invite.`,
    };
  }
  const digest = (v) => crypto.createHash("sha256").update(String(v)).digest();
  if (!crypto.timingSafeEqual(digest(String(provided || "").trim()), digest(configured))) {
    return { status: 403, error: `Invalid ${role.toLowerCase()} invite code.` };
  }
  return null;
}

function csvEscape(value) {
  const str = String(value ?? "");
  if (str.includes('"') || str.includes(",") || str.includes("\n") || str.includes("\r")) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function parseCsvRows(rawText) {
  const text = String(rawText || "").replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(field);
      if (row.some((cell) => cell.trim() !== "")) rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }

  row.push(field);
  if (row.some((cell) => cell.trim() !== "")) rows.push(row);
  return rows;
}

const CSV_HEADER_ALIASES = {
  logDate: new Set(["log date", "log_date", "date", "task date"]),
  todayTask: new Set(["today's task", "todays task", "today_task", "task of today", "task"]),
  workDone: new Set(["work done", "work_done", "work"]),
  blockages: new Set([
    "blockages / problems",
    "blockage / problems",
    "problems & blockages",
    "blockages",
    "blockage",
    "problems",
  ]),
};

function findCsvColumnIndex(headers, aliasSet) {
  return headers.findIndex((h) => aliasSet.has(h.trim().toLowerCase()));
}

function formatLogsCsv(logs, extraColumns = []) {
  const header = [
    ...extraColumns.map((c) => c.label),
    "Log Date",
    "Entered At (Date & Time)",
    "Last Updated At",
    "Today's Task",
    "Work Done",
    "Blockages / Problems",
  ];
  const lines = [header.map(csvEscape).join(",")];
  for (const r of logs) {
    const ts = formatDisplayTimestamp(r.entered_at);
    const upd = r.updated_at ? formatDisplayTimestamp(r.updated_at) : null;
    lines.push(
      [
        ...extraColumns.map((c) => c.value),
        r.log_date,
        `${ts.dateDisplay} ${ts.timeDisplay}`.trim(),
        upd ? `${upd.dateDisplay} ${upd.timeDisplay}`.trim() : "",
        r.today_task,
        r.work_done,
        r.blockages || "None",
      ]
        .map(csvEscape)
        .join(",")
    );
  }
  return lines.join("\r\n");
}

/**
 * Create the application request handler backed by MongoDB (or an injected store).
 */
export function createApp(options = {}) {
  getSessionSecret(); // Refuse to start without it.
  const store = options.store || createMongoStore(options.mongoOptions);
  const nowFn = typeof options.nowFn === "function" ? options.nowFn : () => new Date();

  function getSession(req) {
    const cookies = parseCookies(req.headers.cookie || "");
    return verifySessionToken(cookies[SESSION_COOKIE_NAME]);
  }

  function serveStatic(res, filePath) {
    const cleanPath = filePath.replace(/^\/+/, "");
    const resolved = path.resolve(PUBLIC_DIR, cleanPath);
    if (!resolved.startsWith(path.resolve(PUBLIC_DIR))) {
      sendJson(res, 403, { error: "Forbidden" });
      return;
    }
    if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    const content = fs.readFileSync(resolved);
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Content-Length": content.length,
    });
    res.end(content);
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = url.pathname;
    const method = (req.method || "GET").toUpperCase();
    const session = getSession(req);

    try {
      // A revoked invite also cuts off interns who are already signed in.
      if (session?.role === "intern" && pathname.startsWith("/api/intern/logs")) {
        if (await store.isInternRevoked(session.userId)) {
          return sendJson(res, 403, { error: "You do not have access to log in." });
        }
      }

      // Page routes
      if (method === "GET" && pathname === "/") {
        if (session?.role === "intern") return sendRedirect(res, "/intern");
        if (session?.role === "mentor") return sendRedirect(res, "/mentor");
        return serveStatic(res, "index.html");
      }

      if (method === "GET" && pathname === "/intern") {
        if (session?.role !== "intern") return sendRedirect(res, "/?tab=intern-login");
        return serveStatic(res, "intern.html");
      }

      if (method === "GET" && pathname === "/mentor") {
        if (session?.role !== "mentor") return sendRedirect(res, "/?tab=mentor-login");
        return serveStatic(res, "mentor.html");
      }

      if (method === "GET" && pathname === "/mentor/invites") {
        if (session?.role !== "mentor") return sendRedirect(res, "/?tab=mentor-login");
        return serveStatic(res, "mentor-invites.html");
      }

      if (method === "GET" && pathname.startsWith("/public/")) {
        return serveStatic(res, pathname.slice("/public/".length));
      }

      if (
        method === "GET" &&
        (pathname === "/styles.css" || pathname.startsWith("/js/"))
      ) {
        return serveStatic(res, pathname);
      }

      // Auth & session API
      if (method === "GET" && pathname === "/api/me") {
        if (!session) return sendJson(res, 200, { authenticated: false });
        return sendJson(res, 200, {
          authenticated: true,
          role: session.role,
          userId: session.userId,
          internCode: session.internCode || null,
          username: session.username || null,
          fullName: session.fullName,
        });
      }

      if (method === "GET" && pathname === "/api/config") {
        return sendJson(res, 200, {
          // Both sign-ups always need a code. Mentors use the code from env; interns use a
          // code generated by their mentor. mentorSignupOpen says whether the env code is set.
          mentorInviteRequired: true,
          internInviteRequired: true,
          mentorSignupOpen: Boolean((process.env.MENTOR_INVITE_CODE || "").trim()),
        });
      }

      if (method === "POST" && pathname === "/api/intern/register") {
        const body = await readJsonBody(req);
        const internCode = String(body.internCode || "").trim();
        const fullName = String(body.fullName || "").trim();
        const email = normalizeEmail(body.email);
        const track = String(body.track || "").trim() || "General";
        const password = String(body.password || "");

        // The invite code must be one a mentor generated, still unused, unrevoked, and unexpired.
        // Checked first, with one generic error, so it cannot be used to probe for IDs or codes.
        const inviteCode = normalizeInviteCode(body.inviteCode);
        const now = nowFn();
        const invite = inviteCode ? await store.findInviteCode(inviteCode) : null;
        const inviteExpired = Boolean(invite?.expires_at && Date.parse(invite.expires_at) <= now.getTime());
        if (!invite || invite.revoked || inviteExpired || invite.uses >= invite.max_uses) {
          return sendJson(res, 403, { error: "Invalid or already used intern invite code (or expired)." });
        }

        if (!INTERN_CODE_RE.test(internCode)) {
          return sendJson(res, 400, {
            error:
              "Intern ID must be 2–32 characters using only letters, numbers, dots, underscores, or hyphens.",
          });
        }
        if (fullName.length < 2) {
          return sendJson(res, 400, {
            error: "Please enter your full name (at least 2 characters).",
          });
        }
        if (!email) {
          return sendJson(res, 400, { error: "Please enter a valid email address." });
        }
        if (password.length < 8) {
          return sendJson(res, 400, {
            error: "Password must be at least 8 characters long.",
          });
        }

        const existing = await store.findInternByCode(internCode);
        if (existing) {
          return sendJson(res, 409, {
            error: `Intern ID '${internCode}' is already registered. Please log in or choose another ID.`,
          });
        }

        if (await store.isEmailTaken(email)) {
          return sendJson(res, 409, { error: "This email is already registered." });
        }

        // Atomically claim one use of the code (guards against two interns racing on it).
        const claimed = await store.consumeInviteCode(inviteCode, now.toISOString());
        if (!claimed) {
          return sendJson(res, 403, { error: "Invalid or already used intern invite code (or expired)." });
        }

        const createdAt = getLocalIsoTimestamp(nowFn());
        let created;
        try {
          created = await store.createIntern({
            intern_code: internCode,
            full_name: fullName,
            email,
            track,
            password_hash: hashPassword(password),
            created_at: createdAt,
            mentor_id: claimed.mentor_id,
          });
          await store.recordInviteUse(claimed.id, created.id);
        } catch (err) {
          if (!created) await store.releaseInviteCode(claimed.id);
          if (err?.code === 11000) {
            return sendJson(res, 409, {
              error: `Intern ID '${internCode}' is already registered. Please log in or choose another ID.`,
            });
          }
          throw err;
        }

        const token = createSessionToken({
          role: "intern",
          userId: created.id,
          internCode: created.intern_code,
          fullName: created.full_name,
        });

        return sendJson(
          res,
          201,
          {
            message: `Intern ID '${internCode}' created!`,
            redirect: "/intern",
            intern: { id: created.id, internCode, fullName, track },
          },
          { "Set-Cookie": buildCookieHeader(req, token) }
        );
      }

      if (method === "POST" && pathname === "/api/intern/login") {
        const body = await readJsonBody(req);
        const internCode = String(body.internCode || "").trim();
        const password = String(body.password || "");

        const intern = await store.findInternByCode(internCode);
        if (!intern || !verifyPassword(password, intern.password_hash)) {
          return sendJson(res, 401, { error: "Invalid Intern ID or password." });
        }
        if (await store.isInternRevoked(intern.id)) {
          return sendJson(res, 403, { error: "You do not have access to log in." });
        }

        const token = createSessionToken({
          role: "intern",
          userId: intern.id,
          internCode: intern.intern_code,
          fullName: intern.full_name,
        });

        return sendJson(
          res,
          200,
          { message: "Signed in successfully.", redirect: "/intern" },
          { "Set-Cookie": buildCookieHeader(req, token) }
        );
      }

      if (method === "POST" && pathname === "/api/mentor/register") {
        const body = await readJsonBody(req);
        const username = String(body.username || "").trim();
        const fullName = String(body.fullName || "").trim();
        const email = normalizeEmail(body.email);
        const password = String(body.password || "");
        const inviteCode = String(body.inviteCode || "").trim();

        // Mentors can see every intern's records, so sign-up is invite-only.
        // If MENTOR_INVITE_CODE is not set, mentor sign-up is closed entirely.
        const mentorGate = checkInviteCode(
          "Mentor",
          inviteCode,
          process.env.MENTOR_INVITE_CODE
        );
        if (mentorGate) return sendJson(res, mentorGate.status, { error: mentorGate.error });

        if (!MENTOR_USERNAME_RE.test(username)) {
          return sendJson(res, 400, {
            error:
              "Mentor username must be 3–32 characters using only letters, numbers, dots, underscores, or hyphens.",
          });
        }
        if (fullName.length < 2) {
          return sendJson(res, 400, {
            error: "Please enter your full name (at least 2 characters).",
          });
        }
        if (!email) {
          return sendJson(res, 400, { error: "Please enter a valid email address." });
        }
        if (password.length < 6) {
          return sendJson(res, 400, {
            error: "Mentor password must be at least 6 characters long.",
          });
        }

        const existing = await store.findMentorByUsername(username);
        if (existing) {
          return sendJson(res, 409, {
            error: `Mentor username '${username}' is already taken. Please log in or choose another.`,
          });
        }

        if (await store.isEmailTaken(email)) {
          return sendJson(res, 409, { error: "This email is already registered." });
        }

        let created;
        try {
          created = await store.createMentor({
            username,
            full_name: fullName,
            email,
            password_hash: hashPassword(password),
            created_at: getLocalIsoTimestamp(nowFn()),
          });
        } catch (err) {
          if (err?.code === 11000) {
            return sendJson(res, 409, {
              error: `Mentor username '${username}' is already taken. Please log in or choose another.`,
            });
          }
          throw err;
        }

        const token = createSessionToken({
          role: "mentor",
          userId: created.id,
          username: created.username,
          fullName: created.full_name,
        });

        return sendJson(
          res,
          201,
          {
            message: `Mentor account '${username}' created!`,
            redirect: "/mentor",
          },
          { "Set-Cookie": buildCookieHeader(req, token) }
        );
      }

      if (method === "POST" && pathname === "/api/mentor/login") {
        const body = await readJsonBody(req);
        const username = String(body.username || "").trim();
        const password = String(body.password || "");

        const mentor = await store.findMentorByUsername(username);
        if (!mentor || !verifyPassword(password, mentor.password_hash)) {
          return sendJson(res, 401, { error: "Invalid Mentor username or password." });
        }

        const token = createSessionToken({
          role: "mentor",
          userId: mentor.id,
          username: mentor.username,
          fullName: mentor.full_name,
        });

        return sendJson(
          res,
          200,
          { message: "Mentor signed in.", redirect: "/mentor" },
          { "Set-Cookie": buildCookieHeader(req, token) }
        );
      }

      if (method === "POST" && pathname === "/api/logout") {
        return sendJson(
          res,
          200,
          { message: "Logged out.", redirect: "/" },
          { "Set-Cookie": clearCookieHeader(req) }
        );
      }

      // Intern endpoints
      if (method === "GET" && pathname === "/api/intern/logs") {
        if (session?.role !== "intern") {
          return sendJson(res, 401, { error: "Intern login required." });
        }

        const intern = await store.findInternById(session.userId);
        if (!intern) {
          return sendJson(res, 404, { error: "Intern account not found." });
        }

        const mentor = intern.mentor_id ? await store.findMentorById(intern.mentor_id) : null;
        const rawLogs = await store.listDailyLogsByIntern(session.userId);
        const now = nowFn();
        const allLogs = rawLogs.map((row) => enrichLog(row, now));
        const q = (url.searchParams.get("q") || "").trim().toLowerCase();
        const dateFilter = (url.searchParams.get("date") || "").trim();
        const onlyBlockers = url.searchParams.get("onlyBlockers") === "1";

        let filtered = allLogs;
        if (q) {
          filtered = filtered.filter(
            (l) =>
              l.today_task.toLowerCase().includes(q) ||
              l.work_done.toLowerCase().includes(q) ||
              l.blockages.toLowerCase().includes(q) ||
              l.log_date.toLowerCase().includes(q) ||
              l.log_date_display.toLowerCase().includes(q)
          );
        }
        if (dateFilter) {
          filtered = filtered.filter((l) => l.log_date === dateFilter);
        }
        if (onlyBlockers) {
          filtered = filtered.filter((l) => l.has_blocker);
        }

        return sendJson(res, 200, {
          intern: {
            id: intern.id,
            intern_code: intern.intern_code,
            full_name: intern.full_name,
            mentor_name: mentor ? mentor.full_name : null,
            track: intern.track,
            created_at: intern.created_at,
          },
          stats: {
            totalUpdates: allLogs.length,
            uniqueDays: new Set(allLogs.map((l) => l.log_date)).size,
            blockerUpdates: allLogs.filter((l) => l.has_blocker).length,
          },
          logs: filtered,
        });
      }

      if (method === "GET" && pathname === "/api/intern/logs/export") {
        if (session?.role !== "intern") {
          return sendJson(res, 401, { error: "Intern login required." });
        }
        const intern = await store.findInternById(session.userId);
        if (!intern) {
          return sendJson(res, 404, { error: "Intern account not found." });
        }
        const rows = await store.listDailyLogsByIntern(session.userId);
        const csvBody = formatLogsCsv(rows);
        res.writeHead(200, {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${intern.intern_code}_daily_logs.csv"`,
          "Content-Length": Buffer.byteLength(csvBody),
        });
        res.end(csvBody);
        return;
      }

      if (method === "POST" && pathname === "/api/intern/logs/import") {
        if (session?.role !== "intern") {
          return sendJson(res, 401, { error: "Intern login required." });
        }

        const body = await readJsonBody(req);
        const csvText = typeof body.csvText === "string" ? body.csvText : "";
        if (!csvText.trim()) {
          return sendJson(res, 400, { error: "Please select a non-empty CSV file." });
        }

        const rows = parseCsvRows(csvText);
        if (rows.length < 2) {
          return sendJson(res, 400, {
            error: "CSV must include a header row and at least one data row.",
          });
        }
        if (rows.length - 1 > 500) {
          return sendJson(res, 400, { error: "CSV import supports up to 500 rows at a time." });
        }

        const headers = rows[0];
        const dateIdx = findCsvColumnIndex(headers, CSV_HEADER_ALIASES.logDate);
        const taskIdx = findCsvColumnIndex(headers, CSV_HEADER_ALIASES.todayTask);
        const workIdx = findCsvColumnIndex(headers, CSV_HEADER_ALIASES.workDone);
        const blockerIdx = findCsvColumnIndex(headers, CSV_HEADER_ALIASES.blockages);

        if (dateIdx === -1 || taskIdx === -1 || workIdx === -1) {
          return sendJson(res, 400, {
            error:
              "CSV headers must include Date (or Log Date), Today's Task (or Task of Today), and Work Done.",
          });
        }

        const existingLogs = await store.listDailyLogsByIntern(session.userId);
        const existingDates = new Set(existingLogs.map((l) => l.log_date));
        const now = nowFn();
        const enteredAt = getLocalIsoTimestamp(now);

        let imported = 0;
        let skippedDuplicate = 0;
        let skippedInvalid = 0;

        for (let i = 1; i < rows.length; i += 1) {
          const cells = rows[i];
          const logDate = String(cells[dateIdx] || "").trim();
          const todayTask = String(cells[taskIdx] || "").trim();
          const workDone = String(cells[workIdx] || "").trim();
          const rawBlocker = blockerIdx !== -1 ? String(cells[blockerIdx] || "").trim() : "";
          const blockages = rawBlocker.toLowerCase() === "none" ? "" : rawBlocker;

          if (!DATE_RE.test(logDate) || !todayTask || !workDone) {
            skippedInvalid += 1;
            continue;
          }
          const [y, m, d] = logDate.split("-").map(Number);
          const parsedDate = new Date(y, m - 1, d);
          if (
            parsedDate.getFullYear() !== y ||
            parsedDate.getMonth() !== m - 1 ||
            parsedDate.getDate() !== d
          ) {
            skippedInvalid += 1;
            continue;
          }
          // Same rule as the normal form: logs can only be entered for today.
          if (logDate !== getLocalTodayIso(now)) {
            skippedInvalid += 1;
            continue;
          }
          if (existingDates.has(logDate)) {
            skippedDuplicate += 1;
            continue;
          }

          await store.createDailyLog({
            intern_id: session.userId,
            log_date: logDate,
            today_task: todayTask,
            work_done: workDone,
            blockages,
            entered_at: enteredAt,
          });
          existingDates.add(logDate);
          imported += 1;
        }

        if (imported === 0 && skippedInvalid > 0 && skippedDuplicate === 0) {
          return sendJson(res, 400, {
            error: "No valid rows found in CSV. Only today's date (YYYY-MM-DD) is accepted, and tasks/work must be filled.",
          });
        }

        return sendJson(res, imported > 0 ? 201 : 200, {
          message: `Imported ${imported} log${imported === 1 ? "" : "s"}${skippedDuplicate || skippedInvalid
            ? ` (${skippedDuplicate} duplicate date${skippedDuplicate === 1 ? "" : "s"}, ${skippedInvalid} invalid skipped)`
            : ""
            }.`,
          imported,
          skippedDuplicate,
          skippedInvalid,
        });
      }

      if (method === "POST" && pathname === "/api/intern/logs") {
        if (session?.role !== "intern") {
          return sendJson(res, 401, { error: "Intern login required." });
        }

        const body = await readJsonBody(req);
        const now = nowFn();
        const todayIso = getLocalTodayIso(now);

        const logDate = String(body.logDate || "").trim() || todayIso;
        const todayTask = String(body.todayTask || "").trim();
        const workDone = String(body.workDone || "").trim();
        const blockages = String(body.blockages || "").trim();

        if (!DATE_RE.test(logDate)) {
          return sendJson(res, 400, { error: "Please provide a valid date (YYYY-MM-DD)." });
        }
        if (logDate !== todayIso) {
          return sendJson(res, 400, {
            error: `Daily logs can only be entered for today (${todayIso}), within the 24-hour window of that day.`,
          });
        }
        if (!todayTask) {
          return sendJson(res, 400, { error: "Please enter today's tasks." });
        }
        if (!workDone) {
          return sendJson(res, 400, { error: "Please enter the work done." });
        }

        const logs = await store.listDailyLogsByIntern(session.userId);
        if (logs.some((l) => l.log_date === logDate)) {
          return sendJson(res, 409, { error: "You have already added today's log. You can edit it once." });
        }

        const inserted = await store.createDailyLog({
          intern_id: session.userId,
          log_date: logDate,
          today_task: todayTask,
          work_done: workDone,
          blockages,
          entered_at: getLocalIsoTimestamp(now),
        });

        return sendJson(res, 201, {
          message: "Daily task, work done, and blockage update saved!",
          log: enrichLog(inserted, now),
        });
      }

      const internUpdateMatch = pathname.match(/^\/api\/intern\/logs\/([A-Za-z0-9_-]+)$/);
      if (method === "PUT" && internUpdateMatch) {
        if (session?.role !== "intern") {
          return sendJson(res, 401, { error: "Intern login required." });
        }

        const logId = internUpdateMatch[1];
        const existing = await store.findDailyLogById(logId);

        if (!existing) {
          return sendJson(res, 404, { error: "Daily log not found." });
        }
        if (existing.intern_id !== String(session.userId)) {
          return sendJson(res, 403, { error: "You can only update your own daily logs." });
        }

        const now = nowFn();
        const { canEdit } = getEditWindowForLogDate(existing.log_date, now);
        if (!canEdit) {
          return sendJson(res, 403, {
            error:
              "Update window expired. Logs can only be updated from 12:00 AM of that day until 12:00 AM of the next day.",
          });
        }

        if (existing.updated_at) {
          return sendJson(res, 403, { error: "You have already updated this log once today." });
        }

        const body = await readJsonBody(req);
        const todayTask = String(body.todayTask || "").trim();
        const workDone = String(body.workDone || "").trim();
        const blockages = String(body.blockages || "").trim();

        if (!todayTask) {
          return sendJson(res, 400, { error: "Please enter today's tasks." });
        }
        if (!workDone) {
          return sendJson(res, 400, { error: "Please enter the work done." });
        }

        const updatedRow = await store.updateDailyLog(logId, session.userId, {
          today_task: todayTask,
          work_done: workDone,
          blockages,
          updated_at: getLocalIsoTimestamp(now),
        });

        return sendJson(res, 200, {
          message: "Daily log updated (editable until 12:00 AM tomorrow)!",
          log: enrichLog(updatedRow, now),
        });
      }

      // Mentor endpoints
      const inviteInternMatch = pathname.match(
        /^\/api\/mentor\/invites\/([A-Za-z0-9_-]+)\/interns\/([A-Za-z0-9_-]+)$/
      );
      if (method === "DELETE" && inviteInternMatch) {
        if (session?.role !== "mentor") {
          return sendJson(res, 403, { error: "Mentor login is required to manage invites." });
        }
        const [, inviteId, internId] = inviteInternMatch;
        const removed = await store.removeInternFromInvite(inviteId, internId, session.userId);
        if (!removed) return sendJson(res, 404, { error: "Intern not found on this invite." });
        return sendJson(res, 200, { message: "Intern removed." });
      }

      const inviteRevokeMatch = pathname.match(/^\/api\/mentor\/invites\/([A-Za-z0-9_-]+)$/);
      if (pathname === "/api/mentor/invites" || inviteRevokeMatch) {
        if (session?.role !== "mentor") {
          return sendJson(res, 403, { error: "Mentor login is required to manage invites." });
        }

        const describeInvite = async (inv) => {
          const joined = [];
          for (const internId of inv.used_by) {
            const intern = await store.findInternById(internId);
            if (intern) {
              joined.push({
                id: intern.id,
                full_name: intern.full_name,
                intern_code: intern.intern_code,
                removed: inv.removed_ids.includes(intern.id),
              });
            }
          }
          const isExpired = Boolean(inv.expires_at && Date.parse(inv.expires_at) <= nowFn().getTime());
          const status = inv.revoked
            ? "revoked"
            : isExpired
              ? "expired"
              : inv.uses >= inv.max_uses
                ? "used"
                : "active";
          const expFmt = inv.expires_at ? formatDisplayTimestamp(inv.expires_at) : null;
          return {
            id: inv.id,
            code: inv.code,
            label: inv.label,
            max_uses: inv.max_uses,
            uses: inv.uses,
            status,
            expires_at: inv.expires_at || null,
            expires_display: expFmt ? `${expFmt.dateDisplay} ${expFmt.timeDisplay}` : "No expiry",
            created_at: inv.created_at,
            interns: joined,
          };
        };

        if (method === "GET" && pathname === "/api/mentor/invites") {
          const rows = await store.listInviteCodesByMentor(session.userId);
          return sendJson(res, 200, { invites: await Promise.all(rows.map(describeInvite)) });
        }

        if (method === "POST" && pathname === "/api/mentor/invites") {
          const body = await readJsonBody(req);
          const maxUses = body.maxUses === undefined || body.maxUses === "" ? 1 : Number(body.maxUses);
          if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > MAX_INVITE_USES) {
            return sendJson(res, 400, {
              error: `Max uses must be a whole number between 1 and ${MAX_INVITE_USES}.`,
            });
          }

          let validHours = null;
          if (body.validHours !== undefined && body.validHours !== null && body.validHours !== "") {
            validHours = Number(body.validHours);
          } else if (body.validDays !== undefined && body.validDays !== null && body.validDays !== "") {
            validHours = Number(body.validDays) * 24;
          }
          if (
            validHours !== null &&
            (!Number.isInteger(validHours) || validHours < 1 || validHours > 8760)
          ) {
            return sendJson(res, 400, {
              error: "Validity must be a whole number of hours between 1 and 8760 (1 year).",
            });
          }

          const now = nowFn();
          const expiresAt = validHours !== null ? new Date(now.getTime() + validHours * 3600 * 1000).toISOString() : null;
          const label = String(body.label || "").trim().slice(0, 80);

          let created = null;
          for (let attempt = 0; attempt < 5 && !created; attempt += 1) {
            try {
              created = await store.createInviteCode({
                code: generateInviteCode(),
                mentor_id: session.userId,
                label,
                max_uses: maxUses,
                expires_at: expiresAt,
                created_at: getLocalIsoTimestamp(now),
              });
            } catch (err) {
              if (err?.code !== 11000) throw err;
            }
          }
          if (!created) throw new Error("Could not generate a unique invite code. Please try again.");
          return sendJson(res, 201, { invite: await describeInvite(created) });
        }

        if (method === "DELETE" && inviteRevokeMatch) {
          // Scoped to the signed-in mentor: someone else's invite looks like "not found".
          const revoked = await store.revokeInviteCode(inviteRevokeMatch[1], session.userId);
          if (!revoked) return sendJson(res, 404, { error: "Invite not found." });
          return sendJson(res, 200, { invite: await describeInvite(revoked) });
        }
      }

      if (method === "GET" && pathname === "/api/mentor/interns") {
        if (session?.role !== "mentor") {
          return sendJson(res, 403, { error: "Mentor login is required to view intern records." });
        }

        const removedIds = new Set(await store.listRemovedInternIds(session.userId));
        const summaries = await store.listInternSummaries(session.userId);
        const rows = summaries.filter((r) => !removedIds.has(r.id));
        const interns = rows.map((r) => {
          const latest = formatDisplayTimestamp(r.latest_entered_at);
          const lastUpdated = formatDisplayTimestamp(r.last_updated_at);
          const joined = formatDisplayTimestamp(r.created_at);
          return {
            ...r,
            blocker_count: r.blocker_count || 0,
            latest_date_display: latest.dateDisplay,
            latest_time_display: latest.timeDisplay,
            last_updated_date_display: lastUpdated.dateDisplay,
            last_updated_time_display: lastUpdated.timeDisplay,
            joined_display: joined.dateDisplay,
          };
        });

        const search = (url.searchParams.get("search") || "").trim().toLowerCase();
        const filteredInterns = search
          ? interns.filter(
            (i) =>
              i.full_name.toLowerCase().includes(search) ||
              i.intern_code.toLowerCase().includes(search) ||
              i.track.toLowerCase().includes(search)
          )
          : interns;

        return sendJson(res, 200, {
          mentor: {
            username: session.username,
            fullName: session.fullName,
          },
          summary: {
            totalInterns: interns.length,
            totalLogsAll: interns.reduce((sum, i) => sum + i.total_logs, 0),
            totalBlockersAll: interns.reduce((sum, i) => sum + i.blocker_count, 0),
          },
          interns: filteredInterns,
        });
      }

      const mentorLogsMatch = pathname.match(/^\/api\/mentor\/interns\/([A-Za-z0-9_-]+)\/logs$/);
      if (method === "GET" && mentorLogsMatch) {
        if (session?.role !== "mentor") {
          return sendJson(res, 403, { error: "Mentor login is required to view intern records." });
        }

        const internId = mentorLogsMatch[1];
        const intern = await store.findInternById(internId);
        // A mentor only sees interns who joined with one of their own invite codes.
        const removedIds = await store.listRemovedInternIds(session.userId);
        if (!intern || intern.mentor_id !== String(session.userId) || removedIds.includes(intern.id)) {
          return sendJson(res, 404, { error: "Intern not found." });
        }

        const rawLogs = await store.listDailyLogsByIntern(internId);
        const now = nowFn();
        let logs = rawLogs.map((r) => enrichLog(r, now));
        const dateFilter = (url.searchParams.get("date") || "").trim();
        const onlyBlockers = url.searchParams.get("onlyBlockers") === "1";

        if (dateFilter) logs = logs.filter((l) => l.log_date === dateFilter);
        if (onlyBlockers) logs = logs.filter((l) => l.has_blocker);

        const joined = formatDisplayTimestamp(intern.created_at);
        const lastUpdatedIso = rawLogs.reduce((latest, r) => {
          const ts = r.updated_at || r.entered_at;
          if (!latest) return ts;
          return Date.parse(ts) > Date.parse(latest) ? ts : latest;
        }, null);
        const lastUpdatedDisplay = formatDisplayTimestamp(lastUpdatedIso);

        return sendJson(res, 200, {
          intern: {
            id: intern.id,
            intern_code: intern.intern_code,
            full_name: intern.full_name,
            email: intern.email,
            track: intern.track,
            created_at: intern.created_at,
            joined_display: joined.dateDisplay,
            total_logs: rawLogs.length,
            last_updated_at: lastUpdatedIso,
            last_updated_date_display: lastUpdatedDisplay.dateDisplay,
            last_updated_time_display: lastUpdatedDisplay.timeDisplay,
          },
          logs,
        });
      }

      const mentorExportMatch = pathname.match(/^\/api\/mentor\/interns\/([A-Za-z0-9_-]+)\/export$/);
      if (method === "GET" && mentorExportMatch) {
        if (session?.role !== "mentor") {
          return sendJson(res, 403, { error: "Mentor login is required." });
        }

        const internId = mentorExportMatch[1];
        const intern = await store.findInternById(internId);
        const removedIds = await store.listRemovedInternIds(session.userId);
        if (!intern || intern.mentor_id !== String(session.userId) || removedIds.includes(intern.id)) {
          return sendJson(res, 404, { error: "Intern not found." });
        }

        const rows = await store.listDailyLogsByIntern(internId);
        const csvBody = formatLogsCsv(rows, [
          { label: "Intern ID", value: intern.intern_code },
          { label: "Intern Name", value: intern.full_name },
        ]);
        res.writeHead(200, {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${intern.intern_code}_daily_logs.csv"`,
          "Content-Length": Buffer.byteLength(csvBody),
        });
        res.end(csvBody);
        return;
      }

      return sendJson(res, 404, { error: "Endpoint not found." });
    } catch (err) {
      if (err instanceof SyntaxError) {
        return sendJson(res, 400, { error: "Invalid JSON request body." });
      }
      console.error(`[InternSync] ${method} ${pathname} failed:`, err);
      return sendJson(res, 500, { error: err?.message || "Internal server error" });
    }
  }

  return {
    store,
    handleRequest,
    close() {
      return store.close();
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || "127.0.0.1";
  const app = createApp();
  const server = http.createServer((req, res) => {
    app.handleRequest(req, res);
  });

  server.listen(port, host, () => {
    console.log(`InternSync server running at http://${host}:${port}`);
  });
}