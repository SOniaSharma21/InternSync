import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { hashPassword } from "./auth.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_DB_PATH = path.join(__dirname, "intern_tracker.db");

/**
 * Return local ISO-8601 timestamp with offset, e.g. 2026-12-14T15:15:00+05:30.
 */
export function getLocalIsoTimestamp(now = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  const tzMinutes = -now.getTimezoneOffset();
  const sign = tzMinutes >= 0 ? "+" : "-";
  const absMin = Math.abs(tzMinutes);
  const offset = `${sign}${pad(Math.floor(absMin / 60))}:${pad(absMin % 60)}`;
  return (
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` +
    `T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}${offset}`
  );
}

/**
 * Initialize SQLite database schema and seed default mentor if missing.
 */
export function initDatabase(dbPath = process.env.INTERN_TRACKER_DB || DEFAULT_DB_PATH) {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys = ON;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS interns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      intern_code TEXT NOT NULL UNIQUE,
      full_name TEXT NOT NULL,
      track TEXT NOT NULL DEFAULT 'General',
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS mentors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      full_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS daily_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      intern_id INTEGER NOT NULL,
      log_date TEXT NOT NULL,
      today_task TEXT NOT NULL,
      work_done TEXT NOT NULL,
      blockages TEXT NOT NULL DEFAULT '',
      entered_at TEXT NOT NULL,
      updated_at TEXT,
      FOREIGN KEY (intern_id) REFERENCES interns(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_daily_logs_intern_entered
      ON daily_logs (intern_id, entered_at DESC, id DESC);
  `);

  // Ensure updated_at exists on databases created before this migration
  const logColumns = db.prepare("PRAGMA table_info(daily_logs)").all();
  if (!logColumns.some((col) => col.name === "updated_at")) {
    db.exec("ALTER TABLE daily_logs ADD COLUMN updated_at TEXT;");
  }

  const mentorUsername = (process.env.MENTOR_USERNAME || "mentor_admin").trim();
  const mentorPassword = process.env.MENTOR_PASSWORD || "Mentor@2026";
  const mentorName = (process.env.MENTOR_NAME || "Lead Mentor").trim();

  const existing = db
    .prepare("SELECT id FROM mentors WHERE LOWER(username) = LOWER(?)")
    .get(mentorUsername);

  if (!existing) {
    db.prepare(
      `INSERT INTO mentors (username, full_name, password_hash, created_at)
       VALUES (?, ?, ?, ?)`
    ).run(mentorUsername, mentorName, hashPassword(mentorPassword), getLocalIsoTimestamp());
  }

  return db;
}
