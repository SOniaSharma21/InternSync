import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryStore } from "../db.js";
import { createApp } from "../server.js";
import { createTestClient, issueInvite } from "./helpers.js";

process.env.MENTOR_INVITE_CODE = "mentor-env-code";

const NOW = new Date(2026, 11, 14, 10, 0, 0);
const makeApp = () => createApp({ store: createMemoryStore(), nowFn: () => NOW });

const joinIntern = (client, internCode, inviteCode, email = "intern@example.com") =>
    client.post("/api/intern/register", {
        internCode,
        fullName: "Test Intern",
        email,
        password: "pass1234",
        inviteCode,
    });

const joinMentor = (client, username, email = "mentor@example.com") =>
    client.post("/api/mentor/register", {
        username,
        fullName: "Test Mentor",
        email,
        password: "mentor123",
        inviteCode: "mentor-env-code",
    });

test("interns and mentors cannot use the same email", async () => {
    const app = makeApp();
    try {
        const code = await issueInvite(app, { maxUses: 5 });
        const intern = (id, email) => joinIntern(createTestClient(app), id, code, email);
        const mentor = (name, email) => joinMentor(createTestClient(app), name, email);

        assert.equal((await intern("INT-1", "a@example.com")).status, 201);
        assert.equal((await intern("INT-2", "A@Example.com")).status, 409, "intern reusing an intern's email");
        assert.equal((await mentor("mentor_b", "a@example.com")).status, 409, "mentor reusing an intern's email");

        assert.equal((await mentor("mentor_c", "c@example.com")).status, 201);
        assert.equal((await intern("INT-3", "c@example.com")).status, 409, "intern reusing a mentor's email");
        assert.equal((await mentor("mentor_d", "C@example.com")).status, 409, "mentor reusing a mentor's email");
    } finally {
        await app.close();
    }
});

test("intern can add one log a day and update it only once", async () => {
    const app = makeApp();
    try {
        const intern = createTestClient(app);
        await joinIntern(intern, "INT-1", await issueInvite(app));
        const entry = { logDate: "2026-12-14", todayTask: "Task", workDone: "Work", blockages: "" };

        const first = await intern.post("/api/intern/logs", entry);
        assert.equal(first.status, 201);
        assert.equal((await intern.post("/api/intern/logs", entry)).status, 409);

        const url = `/api/intern/logs/${first.json.log.id}`;
        assert.equal((await intern.put(url, { ...entry, workDone: "First update" })).status, 200);
        assert.equal((await intern.put(url, { ...entry, workDone: "Second update" })).status, 403);

        const history = await intern.get("/api/intern/logs");
        assert.equal(history.json.logs.length, 1);
        assert.equal(history.json.logs[0].work_done, "First update");
    } finally {
        await app.close();
    }
});

test("revoking the invite code removes the intern's access", async () => {
    const app = makeApp();
    try {
        const mentor = createTestClient(app);
        assert.equal((await joinMentor(mentor, "mentor_r")).status, 201);
        const { invite } = (await mentor.post("/api/mentor/invites", {})).json;

        const intern = createTestClient(app);
        assert.equal((await joinIntern(intern, "INT-1", invite.code)).status, 201);
        assert.equal((await mentor.request("DELETE", `/api/mentor/invites/${invite.id}`)).status, 200);

        // Already signed in
        const logs = await intern.get("/api/intern/logs");
        assert.equal(logs.status, 403);
        assert.match(logs.json.error, /do not have access/);

        // Signing in again
        const login = await createTestClient(app).post("/api/intern/login", {
            internCode: "INT-1",
            password: "pass1234",
        });
        assert.equal(login.status, 403);
        assert.match(login.json.error, /do not have access/);
    } finally {
        await app.close();
    }
});

test("invite code validity expires after configured hours", async () => {
    let clock = new Date(2026, 11, 14, 10, 0, 0);
    const app = createApp({ store: createMemoryStore(), nowFn: () => clock });
    try {
        const mentor = createTestClient(app);
        assert.equal((await joinMentor(mentor, "mentor_exp", "mexp@example.com")).status, 201);

        // Invalid validity values rejected
        for (const validHours of [0, -2, 1.5, 9000, "abc"]) {
            const bad = await mentor.post("/api/mentor/invites", { validHours });
            assert.equal(bad.status, 400);
        }

        // Create code valid for 2 hours with maxUses=3
        const created = await mentor.post("/api/mentor/invites", { maxUses: 3, validHours: 2 });
        assert.equal(created.status, 201);
        assert.ok(created.json.invite.expires_at);
        assert.equal(created.json.invite.status, "active");

        // 1h 59m later -> still works
        clock = new Date(2026, 11, 14, 11, 59, 0);
        const intern1 = createTestClient(app);
        assert.equal((await joinIntern(intern1, "INT-EXP1", created.json.invite.code, "e1@example.com")).status, 201);

        // 2h 01m later -> expired
        clock = new Date(2026, 11, 14, 12, 1, 0);
        const intern2 = createTestClient(app);
        const late = await joinIntern(intern2, "INT-EXP2", created.json.invite.code, "e2@example.com");
        assert.equal(late.status, 403);
        assert.match(late.json.error, /expired/i);

        const list = await mentor.get("/api/mentor/invites");
        assert.equal(list.json.invites[0].status, "expired");
    } finally {
        await app.close();
    }
});

test("mentor invites page is separate and dashboards show names without IDs", async () => {
    const app = makeApp();
    try {
        const anon = createTestClient(app);
        assert.equal((await anon.get("/mentor/invites")).status, 302);

        const mentor = createTestClient(app);
        assert.equal((await joinMentor(mentor, "mentor_ui", "mui@example.com")).status, 201);

        const mentorPage = await mentor.get("/mentor");
        assert.equal(mentorPage.status, 200);
        assert.doesNotMatch(mentorPage.text, /nav-mentor-username/);
        assert.doesNotMatch(mentorPage.text, /id="invite-panel"/);
        assert.match(mentorPage.text, /href="\/mentor\/invites"/);

        const invitesPage = await mentor.get("/mentor/invites");
        assert.equal(invitesPage.status, 200);
        assert.match(invitesPage.text, /id="invite-panel"/);
        assert.doesNotMatch(invitesPage.text, /nav-mentor-username/);

        const { invite } = (await mentor.post("/api/mentor/invites", {})).json;
        const intern = createTestClient(app);
        assert.equal((await joinIntern(intern, "INT-UI", invite.code, "iui@example.com")).status, 201);

        const internPage = await intern.get("/intern");
        assert.equal(internPage.status, 200);
        assert.doesNotMatch(internPage.text, /nav-intern-code/);
        assert.match(internPage.text, /import-csv-btn/);

        const logsResp = await intern.get("/api/intern/logs");
        assert.equal(logsResp.status, 200);
        assert.equal(logsResp.json.intern.mentor_name, "Test Mentor");
    } finally {
        await app.close();
    }
});

test("intern can import and export CSV logs without duplicating dates", async () => {
    const app = makeApp();
    try {
        const intern = createTestClient(app);
        await joinIntern(intern, "INT-CSV", await issueInvite(app), "csv@example.com");

        const bad = await intern.post("/api/intern/logs/import", { csvText: "only_header" });
        assert.equal(bad.status, 400);

        const csvPayload = [
            'Log Date,"Today\'s Task",Work Done,Blockages / Problems',
            '2026-12-14,"Setup, lint & build",Configured scripts,Waiting on review',
        ].join("\r\n");

        const imported = await intern.post("/api/intern/logs/import", { csvText: csvPayload });
        assert.equal(imported.status, 201);
        assert.equal(imported.json.imported, 1);

        // Re-importing the same date skips the duplicate
        const dupImport = await intern.post("/api/intern/logs/import", { csvText: csvPayload });
        assert.equal(dupImport.status, 200);
        assert.equal(dupImport.json.imported, 0);
        assert.equal(dupImport.json.skippedDuplicate, 1);

        const history = await intern.get("/api/intern/logs?q=lint");
        assert.equal(history.json.logs.length, 1);
        assert.equal(history.json.logs[0].today_task, "Setup, lint & build");

        const exported = await intern.get("/api/intern/logs/export");
        assert.equal(exported.status, 200);
        assert.match(exported.headers["content-type"], /text\/csv/);
        assert.match(exported.text, /"Setup, lint & build"/);
        assert.match(exported.text, /Waiting on review/);
    } finally {
        await app.close();
    }
});

test("mentor can remove one intern from a shared code without affecting the others", async () => {
    const app = makeApp();
    try {
        const mentor = createTestClient(app);
        await joinMentor(mentor, "mentor_rm", "rm@example.com");
        const { invite } = (await mentor.post("/api/mentor/invites", { maxUses: 3 })).json;

        const interns = [];
        for (const n of [1, 2, 3]) {
            const client = createTestClient(app);
            const res = await joinIntern(client, `INT-${n}`, invite.code, `i${n}@example.com`);
            assert.equal(res.status, 201);
            interns.push(client);
        }
        const listed = async () => (await mentor.get("/api/mentor/interns")).json.interns;
        const removedId = (await listed()).find((i) => i.intern_code === "INT-2").id;
        const url = `/api/mentor/invites/${invite.id}/interns/${removedId}`;

        // Only the mentor who owns the code can remove someone
        const other = createTestClient(app);
        await joinMentor(other, "mentor_other", "other@example.com");
        assert.equal((await other.request("DELETE", url)).status, 404);
        assert.equal((await interns[0].request("DELETE", url)).status, 403);
        assert.equal((await mentor.request("DELETE", `/api/mentor/invites/${invite.id}/interns/nobody`)).status, 404);

        assert.equal((await mentor.request("DELETE", url)).status, 200);

        // The removed intern is cut off, both signed in and signing in again
        assert.equal((await interns[1].get("/api/intern/logs")).status, 403);
        const login = await createTestClient(app).post("/api/intern/login", { internCode: "INT-2", password: "pass1234" });
        assert.equal(login.status, 403);

        // The other two are unaffected
        assert.equal((await interns[0].get("/api/intern/logs")).status, 200);
        assert.equal((await interns[2].get("/api/intern/logs")).status, 200);

        // Mentor's list and records are updated
        assert.deepEqual((await listed()).map((i) => i.intern_code).sort(), ["INT-1", "INT-3"]);
        assert.equal((await mentor.get(`/api/mentor/interns/${removedId}/logs`)).status, 404);
        assert.equal((await mentor.get(`/api/mentor/interns/${removedId}/export`)).status, 404);

        // Removing the same intern twice must not free a second place
        assert.equal((await mentor.request("DELETE", url)).status, 404);

        // One new intern can take the freed place with the same code, and no more
        const replacement = await joinIntern(createTestClient(app), "INT-4", invite.code, "i4@example.com");
        assert.equal(replacement.status, 201);
        const extra = await joinIntern(createTestClient(app), "INT-5", invite.code, "i5@example.com");
        assert.equal(extra.status, 403);
        assert.deepEqual((await listed()).map((i) => i.intern_code).sort(), ["INT-1", "INT-3", "INT-4"]);
    } finally {
        await app.close();
    }
});

test("CSV import accepts only today's date, like the normal form", async () => {
    const app = makeApp();
    try {
        const intern = createTestClient(app);
        await joinIntern(intern, "INT-DATE", await issueInvite(app), "date@example.com");

        const csvText = [
            "Log Date,Today's Task,Work Done",
            "2030-01-01,Future task,Future work",
            "2026-12-13,Past task,Past work",
            "2026-12-14,Today task,Today work",
        ].join("\n");

        const res = await intern.post("/api/intern/logs/import", { csvText });
        assert.equal(res.status, 201);
        assert.equal(res.json.imported, 1);
        assert.equal(res.json.skippedInvalid, 2);

        const history = await intern.get("/api/intern/logs");
        assert.deepEqual(history.json.logs.map((l) => l.log_date), ["2026-12-14"]);
    } finally {
        await app.close();
    }
});