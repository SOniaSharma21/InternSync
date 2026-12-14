# InternSync — Intern & Mentor Daily Progress Tracker (JavaScript + SQLite)

A full-stack **Node.js + Vanilla JavaScript + SQLite** web application with zero external dependencies. Interns create their unique Intern ID, submit daily tasks, work done, and problems/blockages with full submission history, and mentors sign in with a unique mentor login to inspect every intern's timestamped records.

## Tech Stack

- **Backend**: Node.js (`node:http`, `node:crypto`, built-in `node:sqlite`)
- **Frontend**: HTML5, CSS3, Vanilla ES Module JavaScript (`fetch` API)
- **Database**: SQLite (`intern_tracker.db`)

## Features

- **Intern Role**:
  - Create a unique **Intern ID** (e.g., `INT-101`), full name, optional track, and password.
  - Submit daily updates containing **Date** (today only), **Task of Today**, **Work Done**, and **Problems & Blockages**.
  - Update submitted entries only **from 12:00 AM of that day until 12:00 AM of the next day** (`PUT /api/intern/logs/:id`); entries automatically lock at 12:00 AM.
  - Automatic capture of exact submission date and time (`entered_at`) and update timestamp (`updated_at`) in SQLite.
  - View **full submission history** with search, date filter, and blockers-only filter.
- **Mentor Role**:
  - Dedicated **unique Mentor login** (`mentor_admin` / `Mentor@2026` by default, configurable via `MENTOR_USERNAME`, `MENTOR_PASSWORD`, and `MENTOR_NAME` environment variables).
  - Browse the **list of all interns** and click any intern's name to view their complete records:
    - Date & Time when the intern entered the log
    - Task Date
    - Task of Today
    - Work Done
    - Blockages / Problems
  - Filter by date or blockers, search interns, and export an intern's history as CSV.

## Running Locally

```powershell
npm start
```

Or directly:

```powershell
node --no-warnings server.js
```

Then open `http://127.0.0.1:3000` in your browser.

## Running Tests

```powershell
npm test
```
