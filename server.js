import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  SESSION_COOKIE_NAME,
  createSessionToken,
  hashPassword,
  parseCookies,
  verifyPassword,
  verifySessionToken,
} from "./auth.js";
import { getLocalIsoTimestamp, initDatabase } from "./db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const INTERN_CODE_RE = /^[A-Za-z0-9._-]{2,32}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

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

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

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

function buildCookieHeader(token, maxAgeSeconds = 7 * 24 * 60 * 60) {
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;
}

function clearCookieHeader() {
  return `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}

async function readJsonBody(req) {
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
  return JSON.parse(raw);
}

function csvEscape(value) {
  const str = String(value ?? "");
  if (str.includes('"') || str.includes(",") || str.includes("\n") || str.includes("\r")) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Create the application request handler backed by SQLite.
 */
export function createApp(dbPath, options = {}) {
  const db = initDatabase(dbPath);
  const nowFn = typeof options.nowFn === "function" ? options.nowFn : () => new Date();

  function getSession(req) {
    const cookies = parseCookies(req.headers.cookie || "");
    return verifySessionToken(cookies[SESSION_COOKIE_NAME]);
  }

  function serveStatic(res, filePath) {
    const resolved = path.resolve(PUBLIC_DIR, filePath);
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

      if (method === "GET" && pathname.startsWith("/public/")) {
        return serveStatic(res, pathname.slice("/public/".length));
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
          defaultMentorUser: process.env.MENTOR_USERNAME || "mentor_admin",
        });
      }

      if (method === "GET" && pathname === "/api/config") {
        return sendJson(res, 200, {
          defaultMentorUser: process.env.MENTOR_USERNAME || "mentor_admin",
        });
      }

      if (method === "POST" && pathname === "/api/intern/register") {
        const body = await readJsonBody(req);
        const internCode = String(body.internCode || "").trim();
        const fullName = String(body.fullName || "").trim();
        const track = String(body.track || "").trim() || "General";
        const password = String(body.password || "");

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
        if (password.length < 4) {
          return sendJson(res, 400, {
            error: "Password must be at least 4 characters long.",
          });
        }

        const existing = db
          .prepare("SELECT id FROM interns WHERE LOWER(intern_code) = LOWER(?)")
          .get(internCode);
        if (existing) {
          return sendJson(res, 409, {
            error: `Intern ID '${internCode}' is already registered. Please log in or choose another ID.`,
          });
        }

        const createdAt = getLocalIsoTimestamp();
        const result = db
          .prepare(
            `INSERT INTO interns (intern_code, full_name, track, password_hash, created_at)
             VALUES (?, ?, ?, ?, ?)`
          )
          .run(internCode, fullName, track, hashPassword(password), createdAt);

        const token = createSessionToken({
          role: "intern",
          userId: Number(result.lastInsertRowid),
          internCode,
          fullName,
        });

        return sendJson(
          res,
          201,
          {
            message: `Intern ID '${internCode}' created!`,
            redirect: "/intern",
            intern: { id: Number(result.lastInsertRowid), internCode, fullName, track },
          },
          { "Set-Cookie": buildCookieHeader(token) }
        );
      }

      if (method === "POST" && pathname === "/api/intern/login") {
        const body = await readJsonBody(req);
        const internCode = String(body.internCode || "").trim();
        const password = String(body.password || "");

        const intern = db
          .prepare("SELECT * FROM interns WHERE LOWER(intern_code) = LOWER(?)")
          .get(internCode);

        if (!intern || !verifyPassword(password, intern.password_hash)) {
          return sendJson(res, 401, { error: "Invalid Intern ID or password." });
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
          { "Set-Cookie": buildCookieHeader(token) }
        );
      }

      if (method === "POST" && pathname === "/api/mentor/login") {
        const body = await readJsonBody(req);
        const username = String(body.username || "").trim();
        const password = String(body.password || "");

        const mentor = db
          .prepare("SELECT * FROM mentors WHERE LOWER(username) = LOWER(?)")
          .get(username);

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
          { "Set-Cookie": buildCookieHeader(token) }
        );
      }

      if (method === "POST" && pathname === "/api/logout") {
        return sendJson(
          res,
          200,
          { message: "Logged out.", redirect: "/" },
          { "Set-Cookie": clearCookieHeader() }
        );
      }

      // Intern endpoints
      if (method === "GET" && pathname === "/api/intern/logs") {
        if (session?.role !== "intern") {
          return sendJson(res, 401, { error: "Intern login required." });
        }

        const intern = db
          .prepare("SELECT id, intern_code, full_name, track, created_at FROM interns WHERE id = ?")
          .get(session.userId);
        if (!intern) {
          return sendJson(res, 404, { error: "Intern account not found." });
        }

        const rawLogs = db
          .prepare(
            `SELECT id, log_date, today_task, work_done, blockages, entered_at, updated_at
             FROM daily_logs
             WHERE intern_id = ?
             ORDER BY entered_at DESC, id DESC`
          )
          .all(session.userId);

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
              l.blockages.toLowerCase().includes(q)
          );
        }
        if (dateFilter) {
          filtered = filtered.filter((l) => l.log_date === dateFilter);
        }
        if (onlyBlockers) {
          filtered = filtered.filter((l) => l.has_blocker);
        }

        return sendJson(res, 200, {
          intern,
          stats: {
            totalUpdates: allLogs.length,
            uniqueDays: new Set(allLogs.map((l) => l.log_date)).size,
            blockerUpdates: allLogs.filter((l) => l.has_blocker).length,
          },
          logs: filtered,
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

        const enteredAt = getLocalIsoTimestamp(now);
        const result = db
          .prepare(
            `INSERT INTO daily_logs (intern_id, log_date, today_task, work_done, blockages, entered_at)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .run(session.userId, logDate, todayTask, workDone, blockages, enteredAt);

        const inserted = db
          .prepare(
            "SELECT id, log_date, today_task, work_done, blockages, entered_at, updated_at FROM daily_logs WHERE id = ?"
          )
          .get(Number(result.lastInsertRowid));

        return sendJson(res, 201, {
          message: "Daily task, work done, and blockage update saved!",
          log: enrichLog(inserted, now),
        });
      }

      const internUpdateMatch = pathname.match(/^\/api\/intern\/logs\/(\d+)$/);
      if (method === "PUT" && internUpdateMatch) {
        if (session?.role !== "intern") {
          return sendJson(res, 401, { error: "Intern login required." });
        }

        const logId = Number(internUpdateMatch[1]);
        const existing = db
          .prepare(
            "SELECT id, intern_id, log_date, today_task, work_done, blockages, entered_at, updated_at FROM daily_logs WHERE id = ?"
          )
          .get(logId);

        if (!existing) {
          return sendJson(res, 404, { error: "Daily log not found." });
        }
        if (existing.intern_id !== session.userId) {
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

        const updatedAt = getLocalIsoTimestamp(now);
        db.prepare(
          `UPDATE daily_logs
           SET today_task = ?, work_done = ?, blockages = ?, updated_at = ?
           WHERE id = ? AND intern_id = ?`
        ).run(todayTask, workDone, blockages, updatedAt, logId, session.userId);

        const updatedRow = db
          .prepare(
            "SELECT id, log_date, today_task, work_done, blockages, entered_at, updated_at FROM daily_logs WHERE id = ?"
          )
          .get(logId);

        return sendJson(res, 200, {
          message: "Daily log updated (editable until 12:00 AM tomorrow)!",
          log: enrichLog(updatedRow, now),
        });
      }

      // Mentor endpoints
      if (method === "GET" && pathname === "/api/mentor/interns") {
        if (session?.role !== "mentor") {
          return sendJson(res, 403, { error: "Mentor login is required to view intern records." });
        }

        const rows = db
          .prepare(
            `SELECT
               i.id,
               i.intern_code,
               i.full_name,
               i.track,
               i.created_at,
               COUNT(d.id) AS total_logs,
               MAX(d.entered_at) AS latest_entered_at,
               MAX(COALESCE(d.updated_at, d.entered_at)) AS last_updated_at,
               SUM(CASE WHEN TRIM(COALESCE(d.blockages, '')) != '' THEN 1 ELSE 0 END) AS blocker_count
             FROM interns i
             LEFT JOIN daily_logs d ON d.intern_id = i.id
             GROUP BY i.id
             ORDER BY COALESCE(MAX(COALESCE(d.updated_at, d.entered_at)), i.created_at) DESC, i.full_name ASC`
          )
          .all();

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

      const mentorLogsMatch = pathname.match(/^\/api\/mentor\/interns\/(\d+)\/logs$/);
      if (method === "GET" && mentorLogsMatch) {
        if (session?.role !== "mentor") {
          return sendJson(res, 403, { error: "Mentor login is required to view intern records." });
        }

        const internId = Number(mentorLogsMatch[1]);
        const intern = db
          .prepare("SELECT id, intern_code, full_name, track, created_at FROM interns WHERE id = ?")
          .get(internId);
        if (!intern) {
          return sendJson(res, 404, { error: "Intern not found." });
        }

        const rawLogs = db
          .prepare(
            `SELECT id, log_date, today_task, work_done, blockages, entered_at, updated_at
             FROM daily_logs
             WHERE intern_id = ?
             ORDER BY entered_at DESC, id DESC`
          )
          .all(internId);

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
            ...intern,
            joined_display: joined.dateDisplay,
            total_logs: rawLogs.length,
            last_updated_at: lastUpdatedIso,
            last_updated_date_display: lastUpdatedDisplay.dateDisplay,
            last_updated_time_display: lastUpdatedDisplay.timeDisplay,
          },
          logs,
        });
      }

      const mentorExportMatch = pathname.match(/^\/api\/mentor\/interns\/(\d+)\/export$/);
      if (method === "GET" && mentorExportMatch) {
        if (session?.role !== "mentor") {
          return sendJson(res, 403, { error: "Mentor login is required." });
        }

        const internId = Number(mentorExportMatch[1]);
        const intern = db
          .prepare("SELECT intern_code, full_name FROM interns WHERE id = ?")
          .get(internId);
        if (!intern) {
          return sendJson(res, 404, { error: "Intern not found." });
        }

        const rows = db
          .prepare(
            `SELECT log_date, entered_at, updated_at, today_task, work_done, blockages
             FROM daily_logs
             WHERE intern_id = ?
             ORDER BY entered_at DESC, id DESC`
          )
          .all(internId);

        const lines = [
          [
            "Intern ID",
            "Intern Name",
            "Log Date",
            "Entered At (Date & Time)",
            "Last Updated At",
            "Today's Task",
            "Work Done",
            "Blockages / Problems",
          ]
            .map(csvEscape)
            .join(","),
        ];

        for (const r of rows) {
          const ts = formatDisplayTimestamp(r.entered_at);
          const upd = r.updated_at ? formatDisplayTimestamp(r.updated_at) : null;
          lines.push(
            [
              intern.intern_code,
              intern.full_name,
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

        const csvBody = lines.join("\r\n");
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
      return sendJson(res, 500, { error: err?.message || "Internal server error" });
    }
  }

  return {
    db,
    handleRequest,
    close() {
      db.close();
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
