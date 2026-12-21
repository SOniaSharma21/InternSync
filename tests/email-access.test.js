import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryStore } from "../db.js";
import { createApp } from "../server.js";
import { createTestClient } from "./helpers.js";

const MENTOR_CODE = "mentor-env-code";
process.env.MENTOR_INVITE_CODE = MENTOR_CODE;

async function withApp(fn) {
  const store = createMemoryStore();
  const app = createApp({ store, nowFn: () => new Date(2026, 11, 13, 10, 0, 0) });
  try {
    await fn(app, store);
  } finally {
    await app.close();
  }
}

const mentorBody = (username, over = {}) => ({
  username,
  fullName: `Mentor ${username}`,
  email: `${username}@example.com`,
  password: "mentor123",
  inviteCode: MENTOR_CODE,
  ...over,
});

const internBody = (inviteCode, internCode, over = {}) => ({
  internCode,
  fullName: `Intern ${internCode}`,
  email: `${internCode.toLowerCase()}@example.com`,
  password: "pass1234",
  inviteCode,
  ...over,
});

async function newMentor(app, username) {
  const mentor = createTestClient(app);
  assert.equal((await mentor.post("/api/mentor/register", mentorBody(username))).status, 201);
  const invite = (await mentor.post("/api/mentor/invites", {})).json.invite;
  return { mentor, code: invite.code };
}

async function join(app, code, internCode, over) {
  const client = createTestClient(app);
  const res = await client.post("/api/intern/register", internBody(code, internCode, over));
  return { client, res };
}

test("a valid invite works and the emails are saved", async () => {
  await withApp(async (app, store) => {
    const { mentor, code } = await newMentor(app, "mentor_a");
    const { res } = await join(app, code, "INT-1", { email: "  Int.One@Example.COM " });
    assert.equal(res.status, 201);
    assert.equal((await store.findMentorByUsername("mentor_a")).email, "mentor_a@example.com");
    assert.equal((await store.findInternByCode("INT-1")).email, "int.one@example.com");
    const list = await mentor.get("/api/mentor/interns");
    assert.equal(list.json.interns[0].email, "int.one@example.com");
  });
});

test("a used-up or wrong invite code is refused", async () => {
  await withApp(async (app, store) => {
    const { code } = await newMentor(app, "mentor_a");
    assert.equal((await join(app, code, "INT-1")).res.status, 201);

    for (const [internCode, bad] of [["INT-2", code], ["INT-3", "INV-AAAA-BBBB-CCCC"]]) {
      const { res } = await join(app, bad, internCode);
      assert.equal(res.status, 403);
      assert.equal(res.headers["set-cookie"], undefined);
      assert.equal(await store.findInternByCode(internCode), null);
    }
  });
});

test("an intern can't see another mentor's group", async () => {
  await withApp(async (app) => {
    const a = await newMentor(app, "mentor_a");
    const b = await newMentor(app, "mentor_b");
    const alice = (await join(app, a.code, "INT-ALICE")).client;
    const bob = (await join(app, b.code, "INT-BOB")).client;
    const posted = await bob.post("/api/intern/logs", {
      logDate: "2026-12-13",
      todayTask: "bob-secret",
      workDone: "w",
      blockages: "",
    });
    assert.equal(posted.status, 201);
    const bobId = (await b.mentor.get("/api/mentor/interns")).json.interns[0].id;

    for (const path of [
      "/api/mentor/interns",
      "/api/mentor/invites",
      `/api/mentor/interns/${bobId}/logs`,
      `/api/mentor/interns/${bobId}/export`,
    ]) {
      const res = await alice.get(path);
      assert.equal(res.status, 403, path);
      assert.equal(res.text.includes("bob-secret"), false, path);
      assert.equal(res.text.includes("INT-BOB"), false, path);
    }

    const own = await alice.get("/api/intern/logs");
    assert.equal(own.status, 200);
    assert.equal(own.json.logs.length, 0);
  });
});

test("sign-up needs a valid email, and a rejected one does not use up the invite", async () => {
  await withApp(async (app) => {
    const { code } = await newMentor(app, "mentor_a");
    for (const email of [undefined, "", "nope", "a@b", "a b@example.com"]) {
      assert.equal((await join(app, code, "INT-1", { email })).res.status, 400, `intern ${email}`);
      const res = await createTestClient(app).post("/api/mentor/register", mentorBody("mentor_b", { email }));
      assert.equal(res.status, 400, `mentor ${email}`);
    }
    assert.equal((await join(app, code, "INT-1")).res.status, 201);
  });
});
