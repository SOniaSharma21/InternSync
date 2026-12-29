import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryStore } from "../db.js";
import { createApp } from "../server.js";
import { createTestClient, issueInvite } from "./helpers.js";

process.env.MENTOR_INVITE_CODE = "mentor-env-code";

const NOW = new Date(2026, 11, 14, 10, 0, 0);
const makeApp = () => createApp({ store: createMemoryStore(), nowFn: () => NOW });

const joinIntern = (client, internCode, inviteCode) =>
    client.post("/api/intern/register", {
        internCode,
        fullName: "Test Intern",
        email: "intern@example.com",
        password: "pass1234",
        inviteCode,
    });

const joinMentor = (client, username, email = "mentor@example.com") =>
    client.post("/api/mentor/register", {
        username,
        fullName: "Test Mentor",
        email: "mentor@example.com",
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