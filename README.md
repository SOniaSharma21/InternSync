# InternSync — Intern & Mentor Daily Progress Tracker (Node.js + MongoDB)

A full-stack **Node.js + Vanilla JavaScript + MongoDB** web application ready for both local execution and **Vercel** deployment. Interns create their unique Intern ID, submit daily tasks, work done, and problems/blockages (editable strictly from 12:00 AM of that day to 12:00 AM of the next day), and mentors sign in with a unique mentor login to inspect every intern's timestamped records.

## Tech Stack

- **Backend**: Node.js (`node:http`, `node:crypto`, official `mongodb` driver)
- **Frontend**: HTML5, CSS3 (Lavender theme), Vanilla ES Module JavaScript (`fetch` API)
- **Database**: MongoDB (`interns`, `mentors`, `daily_logs` collections)
- **Deployment**: Vercel Serverless Function (`api/index.js` + `vercel.json`)

## Features

- **Intern Role**:
  - Create a unique **Intern ID** (e.g., `INT-101`), full name, optional track, and password.
  - Submit daily updates containing **Date** (today only), **Task of Today**, **Work Done**, and **Problems & Blockages**.
  - Update submitted entries only **from 12:00 AM of that day until 12:00 AM of the next day** (`PUT /api/intern/logs/:id`); entries automatically lock at 12:00 AM.
  - Automatic capture of exact submission date and time (`entered_at`) and update timestamp (`updated_at`) in MongoDB.
  - View **full submission history** with search, date filter, and blockers-only filter.
- **Mentor Role**:
  - Dedicated **unique Mentor login** (`mentor_admin` / `Mentor@2026` by default, configurable via `MENTOR_USERNAME`, `MENTOR_PASSWORD`, and `MENTOR_NAME` environment variables).
  - Browse the **list of all interns** and click any intern's name to view their complete records:
    - Entered Date & Time
    - Last Updated Date & Time
    - Task Date
    - Task of Today
    - Work Done
    - Blockages / Problems
  - Filter by date or blockers, search interns, and export an intern's history as CSV.

## Running Locally

1. Copy `.env.example` to `.env` and set your `MONGODB_URI` (MongoDB Atlas or local MongoDB):

```powershell
Copy-Item .env.example .env
```

2. Install dependencies & start the server:

```powershell
npm install
npm start
```


## Deploying to Vercel

1. Push this repository to GitHub.
2. Import the repository in Vercel.
3. Add the environment variables from `.env.example` (`MONGODB_URI`, `MONGODB_DB_NAME`, `SESSION_SECRET`, and optionally `MENTOR_USERNAME`, `MENTOR_PASSWORD`, `MENTOR_NAME`) in Vercel Project Settings.
4. Deploy — Vercel uses `vercel.json` and `api/index.js`.

## Running Tests

```powershell
npm test
```
**live link** : https://internsync-1.onrender.com/
