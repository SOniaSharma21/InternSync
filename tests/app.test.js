import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { createMemoryStore, createMongoStore } from "../db.js";
import { createApp } from "../server.js";
import { issueInvite } from "./helpers.js";

function createTestClient(app) {
  let cookieJar = "";

  async function request(method, urlPath, bodyObj = null) {
    const payload = bodyObj !== null ? JSON.stringify(bodyObj) : "";
    const req = Readable.from(payload ? [Buffer.from(payload, "utf8")] : []);
    req.method = method;
    req.url = urlPath;
    req.headers = {};
    if (cookieJar) req.headers.cookie = cookieJar;
    if (payload) req.headers["content-type"] = "application/json";

    return new Promise((resolve, reject) => {
      let statusCode = 200;
      let headers = {};
      const chunks = [];

      const res = {
        writeHead(code, hdrs = {}) {
          statusCode = code;
          for (const [k, v] of Object.entries(hdrs)) {
            headers[k.toLowerCase()] = v;
          }
        },
        end(chunk) {
          if (chunk) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8"));
          }
          const setCookie = headers["set-cookie"];
          if (setCookie) {
            const cookiePair = String(setCookie).split(";")[0];
            if (cookiePair.endsWith("=")) {
              cookieJar = "";
            } else {
              cookieJar = cookiePair;
            }
          }
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: statusCode, headers, text, json });
        },
      };

      app.handleRequest(req, res).catch(reject);
    });
  }

  return {
    get: (p) => request("GET", p),
    post: (p, b) => request("POST", p, b),
    put: (p, b) => request("PUT", p, b),
    clearCookies: () => {
      cookieJar = "";
    },
  };
}

test("createMongoStore requires MONGODB_URI when not provided", () => {
  const previous = process.env.MONGODB_URI;
  delete process.env.MONGODB_URI;
  try {
    assert.throws(() => createMongoStore(), /MONGODB_URI environment variable is required/);
  } finally {
    if (previous !== undefined) process.env.MONGODB_URI = previous;
  }
});

test("intern ID registration, duplicate rejection, and login", async () => {
  const app = createApp({ store: createMemoryStore() });
  const client = createTestClient(app);

  try {
    const reg = await client.post("/api/intern/register", {
      inviteCode: await issueInvite(app),
      email: "intern1@example.com",
      internCode: "INT-101",
      fullName: "Aarav Mehta",
      track: "Backend",
      password: "secret123",
    });
    assert.equal(reg.status, 201);
    assert.equal(reg.json.intern.internCode, "INT-101");

    await client.post("/api/logout");

    // Duplicate check (case-insensitive)
    const dup = await client.post("/api/intern/register", {
      inviteCode: await issueInvite(app),
      email: "intern2@example.com",
      internCode: "int-101",
      fullName: "Duplicate User",
      password: "secret123",
    });
    assert.equal(dup.status, 409);
    assert.match(dup.json.error, /already registered/);

    // Login with created ID
    const login = await client.post("/api/intern/login", {
      internCode: "INT-101",
      password: "secret123",
    });
    assert.equal(login.status, 200);
    assert.equal(login.json.redirect, "/intern");
  } finally {
    await app.close();
  }
});

test("intern daily task, work done, blockage submission and full history", async () => {
  let currentTime = new Date(2026, 11, 13, 10, 0, 0);
  const app = createApp({ store: createMemoryStore(), nowFn: () => currentTime });
  const client = createTestClient(app);

  try {
    await client.post("/api/intern/register", {
      inviteCode: await issueInvite(app),
      email: "intern3@example.com",
      internCode: "INT-202",
      fullName: "Neha Verma",
      track: "Frontend",
      password: "pass1234",
    });

    const r1 = await client.post("/api/intern/logs", {
      logDate: "2026-12-13",
      todayTask: "Build login UI",
      workDone: "Completed HTML and CSS",
      blockages: "",
    });
    assert.equal(r1.status, 201);
    assert.ok(r1.json.log.entered_at);

    // Advance clock to next day
    currentTime = new Date(2026, 11, 14, 15, 0, 0);
    const r2 = await client.post("/api/intern/logs", {
      logDate: "2026-12-14",
      todayTask: "Integrate REST API",
      workDone: "Connected auth form fetch",
      blockages: "Waiting for staging credentials",
    });
    assert.equal(r2.status, 201);

    const history = await client.get("/api/intern/logs");
    assert.equal(history.status, 200);
    assert.equal(history.json.stats.totalUpdates, 2);
    assert.equal(history.json.stats.blockerUpdates, 1);
    assert.equal(history.json.logs.length, 2);
    assert.equal(history.json.logs[0].today_task, "Integrate REST API");
    assert.equal(history.json.logs[0].blockages, "Waiting for staging credentials");
    assert.equal(history.json.logs[1].today_task, "Build login UI");

    // Blockers-only filter
    const filtered = await client.get("/api/intern/logs?onlyBlockers=1");
    assert.equal(filtered.json.logs.length, 1);
    assert.equal(filtered.json.logs[0].today_task, "Integrate REST API");
  } finally {
    await app.close();
  }
});

test("intern can submit for today only and update from 12 AM of that day to 12 AM of next day only", async () => {
  let currentTime = new Date(2026, 11, 14, 10, 0, 0);
  const app = createApp({ store: createMemoryStore(), nowFn: () => currentTime });
  const client = createTestClient(app);

  try {
    await client.post("/api/intern/register", {
      inviteCode: await issueInvite(app),
      email: "intern4@example.com",
      internCode: "INT-404",
      fullName: "Meera Joshi",
      track: "QA",
      password: "pass1234",
    });

    // Reject backdated or future-dated submission
    const pastPost = await client.post("/api/intern/logs", {
      logDate: "2026-12-13",
      todayTask: "Old task",
      workDone: "Old work",
      blockages: "",
    });
    assert.equal(pastPost.status, 400);
    assert.match(pastPost.json.error, /24-hour window/);

    // Submit today's log at 10:00 AM on Dec 14
    const created = await client.post("/api/intern/logs", {
      logDate: "2026-12-14",
      todayTask: "Write smoke tests",
      workDone: "Drafted 5 test cases",
      blockages: "Staging down",
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.log.can_edit, true);
    const logId = created.json.log.id;

    // Update at 11:59:59 PM on Dec 14 -> allowed (still before 12:00 AM Dec 15)
    currentTime = new Date(2026, 11, 14, 23, 59, 59);
    const updatedOk = await client.put(`/api/intern/logs/${logId}`, {
      todayTask: "Write smoke tests",
      workDone: "Completed all 8 test cases",
      blockages: "",
    });
    assert.equal(updatedOk.status, 200);
    assert.equal(updatedOk.json.log.work_done, "Completed all 8 test cases");
    assert.equal(updatedOk.json.log.blockages, "");
    assert.ok(updatedOk.json.log.updated_at);
    assert.equal(updatedOk.json.log.can_edit, true);

    // Update at exactly 12:00:00 AM on Dec 15 -> locked (403)
    currentTime = new Date(2026, 11, 15, 0, 0, 0);
    const updatedLate = await client.put(`/api/intern/logs/${logId}`, {
      todayTask: "Tampered task",
      workDone: "Tampered work",
      blockages: "None",
    });
    assert.equal(updatedLate.status, 403);
    assert.match(updatedLate.json.error, /12:00 AM/);

    // History reflects locked state and preserved content
    const history = await client.get("/api/intern/logs");
    assert.equal(history.json.logs[0].can_edit, false);
    assert.equal(history.json.logs[0].work_done, "Completed all 8 test cases");

    // Another intern cannot edit someone else's log
    await client.post("/api/logout");
    await client.post("/api/intern/register", {
      inviteCode: await issueInvite(app),
      email: "intern5@example.com",
      internCode: "INT-405",
      fullName: "Other Intern",
      password: "pass1234",
    });
    currentTime = new Date(2026, 11, 14, 12, 0, 0);
    const crossEdit = await client.put(`/api/intern/logs/${logId}`, {
      todayTask: "Hijack",
      workDone: "Hijack",
      blockages: "",
    });
    assert.equal(crossEdit.status, 403);
  } finally {
    await app.close();
  }
});

test("access control prevents intern from viewing mentor APIs or pages", async () => {
  const app = createApp({ store: createMemoryStore() });
  const client = createTestClient(app);

  try {
    await client.post("/api/intern/register", {
      inviteCode: await issueInvite(app),
      email: "intern6@example.com",
      internCode: "INT-303",
      fullName: "Rohan Das",
      password: "pass1234",
    });

    const mentorApi = await client.get("/api/mentor/interns");
    assert.equal(mentorApi.status, 403);

    const mentorPage = await client.get("/mentor");
    assert.equal(mentorPage.status, 302);
    assert.equal(mentorPage.headers.location, "/?tab=mentor-login");
  } finally {
    await app.close();
  }
});

test("mentor unique login and clicking intern to view all timestamped records", async () => {
  let currentTime = new Date(2026, 11, 14, 10, 0, 0);
  const app = createApp({ store: createMemoryStore(), nowFn: () => currentTime });
  const client = createTestClient(app);

  try {
    const priyaReg = await client.post("/api/intern/register", {
      inviteCode: await issueInvite(app),
      email: "intern7@example.com",
      internCode: "INT-001",
      fullName: "Priya Nair",
      track: "Data",
      password: "pass1234",
    });
    const priyaId = priyaReg.json.intern.id;

    const priyaLog = await client.post("/api/intern/logs", {
      logDate: "2026-12-14",
      todayTask: "Clean customer CSV dataset",
      workDone: "Removed duplicates and normalized dates",
      blockages: "Missing schema doc for column X",
    });
    currentTime = new Date(2026, 11, 14, 14, 30, 15);
    await client.put(`/api/intern/logs/${priyaLog.json.log.id}`, {
      todayTask: "Clean customer CSV dataset",
      workDone: "Removed duplicates, normalized dates, and validated schema",
      blockages: "Missing schema doc for column X",
    });
    await client.post("/api/logout");

    await client.post("/api/intern/register", {
      inviteCode: await issueInvite(app),
      email: "intern8@example.com",
      internCode: "INT-002",
      fullName: "Karan Singh",
      track: "Mobile",
      password: "pass1234",
    });
    await client.post("/api/intern/logs", {
      logDate: "2026-12-14",
      todayTask: "Fix push notifications",
      workDone: "Updated Firebase config",
      blockages: "",
    });
    await client.post("/api/logout");

    // Wrong password rejected
    const badLogin = await client.post("/api/mentor/login", {
      username: "mentor_admin",
      password: "wrong",
    });
    assert.equal(badLogin.status, 401);

    // Valid mentor login
    const okLogin = await client.post("/api/mentor/login", {
      username: "mentor_admin",
      password: process.env.MENTOR_PASSWORD,
    });
    assert.equal(okLogin.status, 200);

    // Mentor sees all intern names and their last updated date & time
    const listResp = await client.get("/api/mentor/interns");
    assert.equal(listResp.status, 200);
    assert.equal(listResp.json.summary.totalInterns, 2);
    const names = listResp.json.interns.map((i) => i.full_name);
    assert.ok(names.includes("Priya Nair"));
    assert.ok(names.includes("Karan Singh"));
    const priyaSummary = listResp.json.interns.find((i) => i.id === priyaId);
    assert.ok(priyaSummary.last_updated_at);
    assert.ok(priyaSummary.last_updated_date_display);
    assert.ok(priyaSummary.last_updated_time_display);
    assert.match(priyaSummary.last_updated_time_display, /02:30:15 PM/);

    // Mentor clicks Priya Nair's name
    const detailResp = await client.get(`/api/mentor/interns/${priyaId}/logs`);
    assert.equal(detailResp.status, 200);
    assert.equal(detailResp.json.intern.full_name, "Priya Nair");
    assert.ok(detailResp.json.intern.last_updated_at);
    assert.match(detailResp.json.intern.last_updated_time_display, /02:30:15 PM/);
    assert.equal(detailResp.json.logs.length, 1);
    assert.equal(detailResp.json.logs[0].today_task, "Clean customer CSV dataset");
    assert.equal(
      detailResp.json.logs[0].work_done,
      "Removed duplicates, normalized dates, and validated schema"
    );
    assert.equal(detailResp.json.logs[0].blockages, "Missing schema doc for column X");
    assert.equal(detailResp.json.logs[0].was_edited, true);
    assert.ok(detailResp.json.logs[0].entered_date_display);
    assert.ok(detailResp.json.logs[0].entered_time_display);
    assert.ok(detailResp.json.logs[0].last_updated_date_display);
    assert.match(detailResp.json.logs[0].last_updated_time_display, /02:30:15 PM/);

    // CSV export works
    const csvResp = await client.get(`/api/mentor/interns/${priyaId}/export`);
    assert.equal(csvResp.status, 200);
    assert.match(csvResp.text, /INT-001/);
    assert.match(csvResp.text, /Missing schema doc for column X/);
  } finally {
    await app.close();
  }
});
