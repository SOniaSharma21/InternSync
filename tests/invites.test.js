import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryStore } from "../db.js";
import { createApp } from "../server.js";
import { createTestClient, issueInvite } from "./helpers.js";

const MENTOR_CODE = "mentor-env-code";
process.env.MENTOR_INVITE_CODE = MENTOR_CODE;

async function withApp(fn) {
  const fixedNow = new Date(2026, 11, 13, 10, 0, 0);
  const app = createApp({ store: createMemoryStore(), nowFn: () => fixedNow });
  try {
    await fn(app);
  } finally {
    await app.close();
  }
}

/** Register a new mentor (using the env code) and return a client signed in as them. */
async function newMentor(app, username) {
  const client = createTestClient(app);
  const res = await client.post("/api/mentor/register", {
    username,
    fullName: `Mentor ${username}`,
    email: `${username}@example.com`,
    password: "mentor123",
    inviteCode: MENTOR_CODE,
  });
  assert.equal(res.status, 201);
  return client;
}

async function joinAsIntern(app, code, internCode, fullName = `Intern ${internCode}`) {
  const client = createTestClient(app);
  const res = await client.post("/api/intern/register", {
    internCode,
    fullName,
    email: `${internCode.toLowerCase()}@example.com`,
    password: "pass1234",
    inviteCode: code,
  });
  return { client, res };
}

const generate = async (mentor, body = {}) => (await mentor.post("/api/mentor/invites", body)).json.invite;

// ---------------------------------------------------------------------------
// Generating and listing
// ---------------------------------------------------------------------------

test("a mentor can generate invite codes: well-formed, unique, single-use by default", async () => {
  await withApp(async (app) => {
    const mentor = await newMentor(app, "mentor_a");
    const res = await mentor.post("/api/mentor/invites", { label: "Priya – Backend" });
    assert.equal(res.status, 201);
    assert.match(res.json.invite.code, /^INV-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    assert.equal(res.json.invite.max_uses, 1);
    assert.equal(res.json.invite.uses, 0);
    assert.equal(res.json.invite.status, "active");
    assert.equal(res.json.invite.label, "Priya – Backend");

    const codes = new Set();
    for (let i = 0; i < 25; i += 1) codes.add((await generate(mentor)).code);
    assert.equal(codes.size, 25, "codes must be unique");

    const list = await mentor.get("/api/mentor/invites");
    assert.equal(list.status, 200);
    assert.equal(list.json.invites.length, 26);
  });
});

test("only a signed-in mentor can generate, list, or revoke invites", async () => {
  await withApp(async (app) => {
    const anon = createTestClient(app);
    assert.equal((await anon.post("/api/mentor/invites", {})).status, 403);
    assert.equal((await anon.get("/api/mentor/invites")).status, 403);

    const code = await issueInvite(app);
    const { client: intern, res } = await joinAsIntern(app, code, "INT-1");
    assert.equal(res.status, 201);
    assert.equal((await intern.post("/api/mentor/invites", {})).status, 403);
    assert.equal((await intern.get("/api/mentor/invites")).status, 403);
    assert.equal((await intern.request("DELETE", "/api/mentor/invites/abc")).status, 403);
  });
});

test("invite max uses must be a whole number from 1 to 100", async () => {
  await withApp(async (app) => {
    const mentor = await newMentor(app, "mentor_a");
    for (const maxUses of [0, -1, 1.5, 101, "abc", null, {}, []]) {
      const res = await mentor.post("/api/mentor/invites", { maxUses });
      assert.equal(res.status, 400, `maxUses=${JSON.stringify(maxUses)}`);
    }
    assert.equal((await mentor.post("/api/mentor/invites", { maxUses: 100 })).status, 201);
    assert.equal((await mentor.post("/api/mentor/invites", { maxUses: "5" })).status, 201);
  });
});

// ---------------------------------------------------------------------------
// Using codes
// ---------------------------------------------------------------------------

test("a single-use code works once, then is rejected for the next intern", async () => {
  await withApp(async (app) => {
    const mentor = await newMentor(app, "mentor_a");
    const inv = await generate(mentor);

    assert.equal((await joinAsIntern(app, inv.code, "INT-1")).res.status, 201);
    const second = await joinAsIntern(app, inv.code, "INT-2");
    assert.equal(second.res.status, 403);
    assert.match(second.res.json.error, /invalid or already used/i);

    const list = await mentor.get("/api/mentor/invites");
    assert.equal(list.json.invites[0].status, "used");
    assert.equal(list.json.invites[0].uses, 1);
    assert.deepEqual(list.json.invites[0].interns.map((i) => i.intern_code), ["INT-1"]);
  });
});

test("a multi-use code works exactly maxUses times", async () => {
  await withApp(async (app) => {
    const mentor = await newMentor(app, "mentor_a");
    const inv = await generate(mentor, { maxUses: 2 });

    assert.equal((await joinAsIntern(app, inv.code, "INT-1")).res.status, 201);
    assert.equal((await joinAsIntern(app, inv.code, "INT-2")).res.status, 201);
    assert.equal((await joinAsIntern(app, inv.code, "INT-3")).res.status, 403);

    const list = await mentor.get("/api/mentor/invites");
    assert.equal(list.json.invites[0].uses, 2);
    assert.equal(list.json.invites[0].interns.length, 2);
  });
});

test("two interns racing for the same single-use code: exactly one gets in", async () => {
  await withApp(async (app) => {
    const mentor = await newMentor(app, "mentor_a");
    const inv = await generate(mentor);
    const results = await Promise.all([
      joinAsIntern(app, inv.code, "INT-1"),
      joinAsIntern(app, inv.code, "INT-2"),
      joinAsIntern(app, inv.code, "INT-3"),
    ]);
    const statuses = results.map((r) => r.res.status).sort();
    assert.deepEqual(statuses, [201, 403, 403]);
  });
});

// ---------------------------------------------------------------------------
// Revoking
// ---------------------------------------------------------------------------

test("a revoked code can no longer be used, but interns who joined with it lose access", async () => {
  await withApp(async (app) => {
    const mentor = await newMentor(app, "mentor_a");
    const inv = await generate(mentor, { maxUses: 5 });
    assert.equal((await joinAsIntern(app, inv.code, "INT-1")).res.status, 201);

    const revoke = await mentor.request("DELETE", `/api/mentor/invites/${inv.id}`);
    assert.equal(revoke.status, 200);
    assert.equal(revoke.json.invite.status, "revoked");

    assert.equal((await joinAsIntern(app, inv.code, "INT-2")).res.status, 403);

    const login = await createTestClient(app).post("/api/intern/login", { internCode: "INT-1", password: "pass1234" });
    assert.equal(login.status, 403);
    const seen = await mentor.get("/api/mentor/interns");
    assert.equal(seen.json.interns.length, 1);
  });
});

test("a mentor cannot revoke another mentor's invite, and unknown IDs are 404", async () => {
  await withApp(async (app) => {
    const a = await newMentor(app, "mentor_a");
    const b = await newMentor(app, "mentor_b");
    const inv = await generate(a);

    assert.equal((await b.request("DELETE", `/api/mentor/invites/${inv.id}`)).status, 404);
    assert.equal((await b.request("DELETE", "/api/mentor/invites/does-not-exist")).status, 404);
    assert.equal((await createTestClient(app).request("DELETE", `/api/mentor/invites/${inv.id}`)).status, 403);

    // Still usable by an intern.
    assert.equal((await joinAsIntern(app, inv.code, "INT-1")).res.status, 201);
  });
});

// ---------------------------------------------------------------------------
// Isolation: each mentor sees only their own interns and invites
// ---------------------------------------------------------------------------

test("a mentor's invite list shows only their own codes", async () => {
  await withApp(async (app) => {
    const a = await newMentor(app, "mentor_a");
    const b = await newMentor(app, "mentor_b");
    const invA = await generate(a, { label: "A's invite" });
    const invB = await generate(b, { label: "B's invite" });

    const listA = (await a.get("/api/mentor/invites")).json.invites;
    const listB = (await b.get("/api/mentor/invites")).json.invites;
    assert.deepEqual(listA.map((i) => i.code), [invA.code]);
    assert.deepEqual(listB.map((i) => i.code), [invB.code]);
  });
});

test("an intern appears only to the mentor whose invite code they used", async () => {
  await withApp(async (app) => {
    const a = await newMentor(app, "mentor_a");
    const b = await newMentor(app, "mentor_b");
    const { client: alice, res: aliceReg } = await joinAsIntern(app, (await generate(a)).code, "INT-ALICE", "Alice");
    const { client: bob, res: bobReg } = await joinAsIntern(app, (await generate(b)).code, "INT-BOB", "Bob");
    assert.equal(aliceReg.status, 201);
    assert.equal(bobReg.status, 201);

    for (const [client, text] of [[alice, "alice-secret"], [bob, "bob-secret"]]) {
      const post = await client.post("/api/intern/logs", {
        logDate: "2026-12-13",
        todayTask: text,
        workDone: text,
        blockages: text,
      });
      assert.equal(post.status, 201);
    }

    const listA = await a.get("/api/mentor/interns");
    const listB = await b.get("/api/mentor/interns");
    assert.deepEqual(listA.json.interns.map((i) => i.intern_code), ["INT-ALICE"]);
    assert.deepEqual(listB.json.interns.map((i) => i.intern_code), ["INT-BOB"]);
    assert.equal(listA.json.summary.totalInterns, 1);
    assert.equal(listB.json.summary.totalInterns, 1);

    // Search cannot surface another mentor's intern either.
    const search = await a.get("/api/mentor/interns?search=bob");
    assert.equal(search.json.interns.length, 0);
    assert.equal(JSON.stringify(listA.json).includes("Bob"), false);
    assert.equal(listA.json.summary.totalLogsAll, 1, "totals count only this mentor's interns");
    assert.equal(listB.json.summary.totalLogsAll, 1);
  });
});

test("a mentor cannot read or export another mentor's intern by ID", async () => {
  await withApp(async (app) => {
    const a = await newMentor(app, "mentor_a");
    const b = await newMentor(app, "mentor_b");
    const alice = (await joinAsIntern(app, (await generate(a)).code, "INT-ALICE", "Alice")).client;
    const bob = (await joinAsIntern(app, (await generate(b)).code, "INT-BOB", "Bob")).client;
    await alice.post("/api/intern/logs", { logDate: "2026-12-13", todayTask: "alice-secret", workDone: "w", blockages: "" });
    await bob.post("/api/intern/logs", { logDate: "2026-12-13", todayTask: "bob-secret", workDone: "w", blockages: "" });

    const aliceId = (await a.get("/api/mentor/interns")).json.interns[0].id;
    const bobId = (await b.get("/api/mentor/interns")).json.interns[0].id;

    // Own intern: allowed.
    assert.equal((await a.get(`/api/mentor/interns/${aliceId}/logs`)).status, 200);
    const own = await a.get(`/api/mentor/interns/${aliceId}/export`);
    assert.equal(own.status, 200);
    assert.match(own.text, /alice-secret/);

    // Someone else's intern: indistinguishable from "does not exist".
    const crossLogs = await a.get(`/api/mentor/interns/${bobId}/logs`);
    const crossExport = await a.get(`/api/mentor/interns/${bobId}/export`);
    const missing = await a.get("/api/mentor/interns/000000000000000000000999/logs");
    assert.equal(crossLogs.status, 404);
    assert.equal(crossExport.status, 404);
    assert.equal(missing.status, 404);
    assert.equal(crossLogs.json.error, missing.json.error);
    assert.equal(crossExport.text.includes("Bob"), false);
    assert.equal(crossExport.text.includes("bob-secret"), false);
    assert.equal(JSON.stringify(crossLogs.json).includes("bob-secret"), false);

    // And in the other direction.
    assert.equal((await b.get(`/api/mentor/interns/${aliceId}/logs`)).status, 404);
    assert.equal((await b.get(`/api/mentor/interns/${aliceId}/export`)).status, 404);
  });
});

test("the seeded default mentor does not see other mentors' interns either", async () => {
  await withApp(async (app) => {
    const a = await newMentor(app, "mentor_a");
    await joinAsIntern(app, (await generate(a)).code, "INT-ALICE", "Alice");

    const admin = createTestClient(app);
    await admin.post("/api/mentor/login", { username: "mentor_admin", password: process.env.MENTOR_PASSWORD });
    const list = await admin.get("/api/mentor/interns");
    assert.equal(list.status, 200);
    assert.equal(list.json.interns.length, 0);
  });
});

test("the store refuses to create an intern with no mentor", async () => {
  const store = createMemoryStore();
  await assert.rejects(
    () => store.createIntern({ intern_code: "INT-X", full_name: "No Mentor", password_hash: "x", created_at: "now" }),
    /must belong to a mentor/
  );
});
