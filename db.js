import dns from "node:dns";
import { MongoClient, ObjectId } from "mongodb";
import { hashPassword } from "./auth.js";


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

function toInternDto(doc) {
  if (!doc) return null;
  return {
    id: String(doc._id),
    intern_code: doc.intern_code,
    full_name: doc.full_name,
    email: doc.email || "",
    track: doc.track || "General",
    mentor_id: doc.mentor_id ? String(doc.mentor_id) : null,
    password_hash: doc.password_hash,
    created_at: doc.created_at,
  };
}

function toInviteDto(doc) {
  if (!doc) return null;
  return {
    id: String(doc._id ?? doc.id),
    code: doc.code,
    mentor_id: String(doc.mentor_id),
    label: doc.label || "",
    max_uses: doc.max_uses,
    uses: doc.uses || 0,
    revoked: Boolean(doc.revoked),
    expires_at: doc.expires_at || null,
    used_by: [...(doc.used_by || [])].map(String),
    removed_ids: [...(doc.removed_ids || [])].map(String),
    created_at: doc.created_at,
  };
}

function toMentorDto(doc) {
  if (!doc) return null;
  return {
    id: String(doc._id),
    username: doc.username,
    full_name: doc.full_name,
    email: doc.email || "",
    password_hash: doc.password_hash,
    created_at: doc.created_at,
  };
}

function toLogDto(doc) {
  if (!doc) return null;
  return {
    id: String(doc._id),
    intern_id: String(doc.intern_id),
    log_date: doc.log_date,
    today_task: doc.today_task,
    work_done: doc.work_done,
    blockages: doc.blockages || "",
    entered_at: doc.entered_at,
    updated_at: doc.updated_at || null,
  };
}

function parseObjectId(id) {
  if (!ObjectId.isValid(id)) return null;
  return new ObjectId(id);
}


function getFirstMentorSeed() {
  const password = process.env.MENTOR_PASSWORD || "";
  if (!password.trim()) return null;
  if (password.length < 6) {
    throw new Error("MENTOR_PASSWORD must be at least 6 characters long.");
  }
  return {
    username: (process.env.MENTOR_USERNAME || "mentor_admin").trim(),
    password,
    fullName: (process.env.MENTOR_NAME || "Lead Mentor").trim(),
    email: (process.env.MENTOR_EMAIL || "").trim().toLowerCase(),
  };
}


async function connectMongoWithDnsFallback(uri) {
  const client = new MongoClient(uri, {
    maxPoolSize: 10,
    serverSelectionTimeoutMS: 8000,
  });
  try {
    await client.connect();
    return client;
  } catch (err) {
    await client.close().catch(() => { });
    const isSrvLookupFailure =
      uri.startsWith("mongodb+srv://") &&
      (err?.code === "ECONNREFUSED" ||
        err?.code === "ETIMEOUT" ||
        /querySrv|queryTxt/i.test(err?.message || ""));
    if (!isSrvLookupFailure) throw err;

    // Windows/ISP DNS resolvers often refuse SRV queries; retry once with public IPv4 DNS.
    dns.setServers(["8.8.8.8", "1.1.1.1"]);
    if (typeof dns.setDefaultResultOrder === "function") {
      dns.setDefaultResultOrder("ipv4first");
    }
    const retryClient = new MongoClient(uri, {
      maxPoolSize: 10,
      serverSelectionTimeoutMS: 8000,
    });
    await retryClient.connect();
    return retryClient;
  }
}

export function createMongoStore(options = {}) {
  const uri = options.uri || process.env.MONGODB_URI;
  const dbName = options.dbName || process.env.MONGODB_DB_NAME || "internsync";

  if (!uri) {
    throw new Error(
      "MONGODB_URI environment variable is required. Set it in .env locally or in Vercel Environment Variables."
    );
  }

  let setupPromise = null;

  async function getDb() {
    if (setupPromise) return setupPromise;

    setupPromise = (async () => {
      if (!globalThis.__internsyncMongoClients) {
        globalThis.__internsyncMongoClients = new Map();
      }
      const cacheKey = `${uri}::${dbName}`;
      let cached = globalThis.__internsyncMongoClients.get(cacheKey);

      if (!cached) {
        const client = await connectMongoWithDnsFallback(uri);
        const db = client.db(dbName);

        const interns = db.collection("interns");
        const mentors = db.collection("mentors");
        const dailyLogs = db.collection("daily_logs");
        const inviteCodes = db.collection("invite_codes");

        await Promise.all([
          inviteCodes.createIndex({ code: 1 }, { unique: true }),
          inviteCodes.createIndex({ mentor_id: 1 }),
          interns.createIndex({ mentor_id: 1 }),
          interns.createIndex({ intern_code_lower: 1 }, { unique: true }),
          mentors.createIndex({ username_lower: 1 }, { unique: true }),
          dailyLogs.createIndex({ intern_id: 1, entered_at: -1 }),
        ]);

        const seed = getFirstMentorSeed();
        if (seed && (await mentors.countDocuments({}, { limit: 1 })) === 0) {
          try {
            await mentors.insertOne({
              username: seed.username,
              username_lower: seed.username.toLowerCase(),
              full_name: seed.fullName,
              email: seed.email,
              password_hash: hashPassword(seed.password),
              created_at: getLocalIsoTimestamp(),
            });
          } catch (err) {
            if (err?.code !== 11000) throw err; // Another instance created it first.
          }
        }

        cached = { client, db };
        globalThis.__internsyncMongoClients.set(cacheKey, cached);
      }

      return cached.db;
    })().catch((err) => {
      setupPromise = null;
      throw err;
    });

    return setupPromise;
  }

  return {
    async findInternByCode(internCode) {
      const db = await getDb();
      const doc = await db.collection("interns").findOne({
        intern_code_lower: String(internCode || "").trim().toLowerCase(),
      });
      return toInternDto(doc);
    },

    async findInternById(id) {
      const oid = parseObjectId(id);
      if (!oid) return null;
      const db = await getDb();
      const doc = await db.collection("interns").findOne({ _id: oid });
      return toInternDto(doc);
    },

    async createIntern({ intern_code, full_name, email, track, password_hash, created_at, mentor_id }) {
      if (!mentor_id) throw new Error("An intern must belong to a mentor.");
      const db = await getDb();
      const doc = {
        intern_code,
        intern_code_lower: intern_code.toLowerCase(),
        full_name,
        email: email || "",
        track: track || "General",
        mentor_id: String(mentor_id),
        password_hash,
        created_at,
      };
      const res = await db.collection("interns").insertOne(doc);
      return toInternDto({ ...doc, _id: res.insertedId });
    },

    async findMentorByUsername(username) {
      const db = await getDb();
      const doc = await db.collection("mentors").findOne({
        username_lower: String(username || "").trim().toLowerCase(),
      });
      return toMentorDto(doc);
    },

    async findMentorById(id) {
      const oid = parseObjectId(id);
      if (!oid) return null;
      const db = await getDb();
      const doc = await db.collection("mentors").findOne({ _id: oid });
      return toMentorDto(doc);
    },

    async createMentor({ username, full_name, email, password_hash, created_at }) {
      const db = await getDb();
      const doc = {
        username,
        username_lower: username.toLowerCase(),
        full_name,
        email: email || "",
        password_hash,
        created_at,
      };
      const res = await db.collection("mentors").insertOne(doc);
      return toMentorDto({ ...doc, _id: res.insertedId });
    },

    async createInviteCode({ code, mentor_id, label, max_uses, expires_at = null, created_at }) {
      const db = await getDb();
      const doc = {
        code,
        mentor_id: String(mentor_id),
        label: label || "",
        max_uses,
        uses: 0,
        revoked: false,
        expires_at: expires_at || null,
        used_by: [],
        created_at,
      };
      const res = await db.collection("invite_codes").insertOne(doc);
      return toInviteDto({ ...doc, _id: res.insertedId });
    },

    async findInviteCode(code) {
      const db = await getDb();
      return toInviteDto(await db.collection("invite_codes").findOne({ code }));
    },

    async listInviteCodesByMentor(mentorId) {
      const db = await getDb();
      const docs = await db
        .collection("invite_codes")
        .find({ mentor_id: String(mentorId) })
        .sort({ created_at: -1, _id: -1 })
        .toArray();
      return docs.map(toInviteDto);
    },

    // Atomically claims one use; returns null if the code is unknown, revoked, expired, or used up.
    async consumeInviteCode(code, nowUtcIso = new Date().toISOString()) {
      const db = await getDb();
      const updated = await db.collection("invite_codes").findOneAndUpdate(
        {
          code,
          revoked: false,
          $expr: { $lt: ["$uses", "$max_uses"] },
          $or: [{ expires_at: null }, { expires_at: { $exists: false } }, { expires_at: { $gt: nowUtcIso } }],
        },
        { $inc: { uses: 1 } },
        { returnDocument: "after" }
      );
      return toInviteDto(updated);
    },

    async recordInviteUse(inviteId, internId) {
      const oid = parseObjectId(inviteId);
      if (!oid) return;
      const db = await getDb();
      await db.collection("invite_codes").updateOne({ _id: oid }, { $push: { used_by: String(internId) } });
    },

    async isEmailTaken(email) {
      const db = await getDb();
      const found =
        (await db.collection("interns").findOne({ email })) || (await db.collection("mentors").findOne({ email }));
      return Boolean(found);
    },

    async isInternRevoked(internId) {
      const db = await getDb();
      const doc = await db.collection("invite_codes").findOne({
        $or: [{ used_by: String(internId), revoked: true }, { removed_ids: String(internId) }],
      });
      return Boolean(doc);
    },

    async removeInternFromInvite(inviteId, internId, mentorId) {
      const oid = parseObjectId(inviteId);
      if (!oid) return false;
      const db = await getDb();
      const result = await db
        .collection("invite_codes")
        .updateOne(
          // $ne makes sure one removal can only free one place
          { _id: oid, mentor_id: String(mentorId), used_by: String(internId), removed_ids: { $ne: String(internId) } },
          { $addToSet: { removed_ids: String(internId) }, $inc: { uses: -1 } }
        );
      return result.matchedCount > 0;
    },

    async listRemovedInternIds(mentorId) {
      const db = await getDb();
      const docs = await db.collection("invite_codes").find({ mentor_id: String(mentorId) }).toArray();
      return docs.flatMap((d) => (d.removed_ids || []).map(String));
    },

    async releaseInviteCode(inviteId) {
      const oid = parseObjectId(inviteId);
      if (!oid) return;
      const db = await getDb();
      await db.collection("invite_codes").updateOne({ _id: oid, uses: { $gt: 0 } }, { $inc: { uses: -1 } });
    },

    async revokeInviteCode(inviteId, mentorId) {
      const oid = parseObjectId(inviteId);
      if (!oid) return null;
      const db = await getDb();
      const updated = await db
        .collection("invite_codes")
        .findOneAndUpdate(
          { _id: oid, mentor_id: String(mentorId) },
          { $set: { revoked: true } },
          { returnDocument: "after" }
        );
      return toInviteDto(updated);
    },

    async createDailyLog({ intern_id, log_date, today_task, work_done, blockages, entered_at }) {
      const db = await getDb();
      const doc = {
        intern_id: String(intern_id),
        log_date,
        today_task,
        work_done,
        blockages: blockages || "",
        entered_at,
        updated_at: null,
      };
      const res = await db.collection("daily_logs").insertOne(doc);
      return toLogDto({ ...doc, _id: res.insertedId });
    },

    async findDailyLogById(id) {
      const oid = parseObjectId(id);
      if (!oid) return null;
      const db = await getDb();
      const doc = await db.collection("daily_logs").findOne({ _id: oid });
      return toLogDto(doc);
    },

    async updateDailyLog(id, internId, { today_task, work_done, blockages, updated_at }) {
      const oid = parseObjectId(id);
      if (!oid) return null;
      const db = await getDb();
      const updated = await db.collection("daily_logs").findOneAndUpdate(
        { _id: oid, intern_id: String(internId) },
        {
          $set: {
            today_task,
            work_done,
            blockages: blockages || "",
            updated_at,
          },
        },
        { returnDocument: "after" }
      );
      return toLogDto(updated);
    },

    async listDailyLogsByIntern(internId) {
      const db = await getDb();
      const docs = await db
        .collection("daily_logs")
        .find({ intern_id: String(internId) })
        .sort({ entered_at: -1, _id: -1 })
        .toArray();
      return docs.map(toLogDto);
    },

    async listInternSummaries(mentorId) {
      const db = await getDb();
      const [internDocs, logAgg] = await Promise.all([
        db.collection("interns").find({ mentor_id: String(mentorId) }).toArray(),
        db
          .collection("daily_logs")
          .aggregate([
            {
              $addFields: {
                effective_updated_at: { $ifNull: ["$updated_at", "$entered_at"] },
                has_blocker_int: {
                  $cond: [
                    { $gt: [{ $strLenCP: { $trim: { input: { $ifNull: ["$blockages", ""] } } } }, 0] },
                    1,
                    0,
                  ],
                },
              },
            },
            {
              $group: {
                _id: "$intern_id",
                total_logs: { $sum: 1 },
                latest_entered_at: { $max: "$entered_at" },
                last_updated_at: { $max: "$effective_updated_at" },
                blocker_count: { $sum: "$has_blocker_int" },
              },
            },
          ])
          .toArray(),
      ]);

      const statsByIntern = new Map(logAgg.map((row) => [String(row._id), row]));
      return internDocs
        .map((doc) => {
          const id = String(doc._id);
          const stats = statsByIntern.get(id);
          return {
            id,
            intern_code: doc.intern_code,
            full_name: doc.full_name,
            email: doc.email || "",
            track: doc.track || "General",
            created_at: doc.created_at,
            total_logs: stats?.total_logs || 0,
            latest_entered_at: stats?.latest_entered_at || null,
            last_updated_at: stats?.last_updated_at || null,
            blocker_count: stats?.blocker_count || 0,
          };
        })
        .sort((a, b) => {
          const tsA = a.last_updated_at || a.created_at || "";
          const tsB = b.last_updated_at || b.created_at || "";
          if (tsA !== tsB) return tsB.localeCompare(tsA);
          return a.full_name.localeCompare(b.full_name);
        });
    },

    async close() {
      if (globalThis.__internsyncMongoClients) {
        const cacheKey = `${uri}::${dbName}`;
        const cached = globalThis.__internsyncMongoClients.get(cacheKey);
        if (cached) {
          await cached.client.close();
          globalThis.__internsyncMongoClients.delete(cacheKey);
        }
      }
      setupPromise = null;
    },
  };
}

/**
 * In-memory store matching the MongoDB store contract for offline unit/integration tests.
 */
export function createMemoryStore() {
  let seq = 1;
  const nextId = () => new ObjectId(String(seq++).padStart(24, "0")).toHexString();

  const interns = [];
  const mentors = [];
  const dailyLogs = [];
  const inviteCodes = [];

  const seed = getFirstMentorSeed();
  if (seed) {
    mentors.push({
      id: nextId(),
      username: seed.username,
      username_lower: seed.username.toLowerCase(),
      full_name: seed.fullName,
      email: seed.email,
      password_hash: hashPassword(seed.password),
      created_at: getLocalIsoTimestamp(),
    });
  }

  return {
    async findInternByCode(internCode) {
      const target = String(internCode || "").trim().toLowerCase();
      return interns.find((i) => i.intern_code.toLowerCase() === target) || null;
    },

    async findInternById(id) {
      return interns.find((i) => i.id === String(id)) || null;
    },

    async createIntern({ intern_code, full_name, email, track, password_hash, created_at, mentor_id }) {
      if (!mentor_id) throw new Error("An intern must belong to a mentor.");
      const existing = await this.findInternByCode(intern_code);
      if (existing) {
        const err = new Error("Duplicate intern_code");
        err.code = 11000;
        throw err;
      }
      const doc = {
        id: nextId(),
        intern_code,
        full_name,
        email: email || "",
        track: track || "General",
        mentor_id: String(mentor_id),
        password_hash,
        created_at,
      };
      interns.push(doc);
      return { ...doc };
    },

    async findMentorByUsername(username) {
      const target = String(username || "").trim().toLowerCase();
      return mentors.find((m) => m.username.toLowerCase() === target) || null;
    },

    async findMentorById(id) {
      return mentors.find((m) => m.id === String(id)) || null;
    },

    async createMentor({ username, full_name, email, password_hash, created_at }) {
      const existing = await this.findMentorByUsername(username);
      if (existing) {
        const err = new Error("Duplicate mentor username");
        err.code = 11000;
        throw err;
      }
      const doc = {
        id: nextId(),
        username,
        username_lower: username.toLowerCase(),
        full_name,
        email: email || "",
        password_hash,
        created_at,
      };
      mentors.push(doc);
      return { ...doc };
    },

    async createInviteCode({ code, mentor_id, label, max_uses, expires_at = null, created_at }) {
      if (inviteCodes.some((c) => c.code === code)) {
        const err = new Error("Duplicate invite code");
        err.code = 11000;
        throw err;
      }
      const doc = {
        id: nextId(),
        code,
        mentor_id: String(mentor_id),
        label: label || "",
        max_uses,
        uses: 0,
        revoked: false,
        expires_at: expires_at || null,
        used_by: [],
        created_at,
      };
      inviteCodes.push(doc);
      return toInviteDto(doc);
    },

    async findInviteCode(code) {
      return toInviteDto(inviteCodes.find((c) => c.code === code));
    },

    async listInviteCodesByMentor(mentorId) {
      return inviteCodes
        .filter((c) => c.mentor_id === String(mentorId))
        .reverse()
        .map(toInviteDto);
    },

    async consumeInviteCode(code, nowUtcIso = new Date().toISOString()) {
      const c = inviteCodes.find((x) => x.code === code);
      if (!c || c.revoked || c.uses >= c.max_uses) return null;
      if (c.expires_at && Date.parse(c.expires_at) <= Date.parse(nowUtcIso)) return null;
      c.uses += 1;
      return toInviteDto(c);
    },

    async recordInviteUse(inviteId, internId) {
      const c = inviteCodes.find((x) => x.id === String(inviteId));
      if (c) c.used_by.push(String(internId));
    },

    async isEmailTaken(email) {
      return [...interns, ...mentors].some((u) => u.email === email);
    },

    async isInternRevoked(internId) {
      const id = String(internId);
      return inviteCodes.some((c) => (c.revoked && c.used_by.includes(id)) || c.removed_ids?.includes(id));
    },

    async removeInternFromInvite(inviteId, internId, mentorId) {
      const c = inviteCodes.find((x) => x.id === String(inviteId) && x.mentor_id === String(mentorId));
      if (!c || !c.used_by.includes(String(internId)) || c.removed_ids?.includes(String(internId))) return false;
      c.removed_ids = [...(c.removed_ids || []), String(internId)];
      c.uses -= 1;
      return true;
    },

    async listRemovedInternIds(mentorId) {
      return inviteCodes.filter((c) => c.mentor_id === String(mentorId)).flatMap((c) => c.removed_ids || []);
    },

    async releaseInviteCode(inviteId) {
      const c = inviteCodes.find((x) => x.id === String(inviteId));
      if (c && c.uses > 0) c.uses -= 1;
    },

    async revokeInviteCode(inviteId, mentorId) {
      const c = inviteCodes.find((x) => x.id === String(inviteId) && x.mentor_id === String(mentorId));
      if (!c) return null;
      c.revoked = true;
      return toInviteDto(c);
    },

    async createDailyLog({ intern_id, log_date, today_task, work_done, blockages, entered_at }) {
      const doc = {
        id: nextId(),
        intern_id: String(intern_id),
        log_date,
        today_task,
        work_done,
        blockages: blockages || "",
        entered_at,
        updated_at: null,
      };
      dailyLogs.push(doc);
      return { ...doc };
    },

    async findDailyLogById(id) {
      return dailyLogs.find((l) => l.id === String(id)) || null;
    },

    async updateDailyLog(id, internId, { today_task, work_done, blockages, updated_at }) {
      const idx = dailyLogs.findIndex(
        (l) => l.id === String(id) && l.intern_id === String(internId)
      );
      if (idx === -1) return null;
      dailyLogs[idx] = {
        ...dailyLogs[idx],
        today_task,
        work_done,
        blockages: blockages || "",
        updated_at,
      };
      return { ...dailyLogs[idx] };
    },

    async listDailyLogsByIntern(internId) {
      return dailyLogs
        .filter((l) => l.intern_id === String(internId))
        .sort((a, b) => {
          if (a.entered_at !== b.entered_at) return b.entered_at.localeCompare(a.entered_at);
          return b.id.localeCompare(a.id);
        })
        .map((l) => ({ ...l }));
    },

    async listInternSummaries(mentorId) {
      return interns
        .filter((intern) => intern.mentor_id === String(mentorId))
        .map((intern) => {
          const logs = dailyLogs.filter((l) => l.intern_id === intern.id);
          const latestEnteredAt = logs.reduce(
            (max, l) => (!max || l.entered_at > max ? l.entered_at : max),
            null
          );
          const lastUpdatedAt = logs.reduce((max, l) => {
            const ts = l.updated_at || l.entered_at;
            return !max || ts > max ? ts : max;
          }, null);
          const blockerCount = logs.filter((l) => (l.blockages || "").trim().length > 0).length;

          return {
            id: intern.id,
            intern_code: intern.intern_code,
            full_name: intern.full_name,
            email: intern.email,
            track: intern.track,
            created_at: intern.created_at,
            total_logs: logs.length,
            latest_entered_at: latestEnteredAt,
            last_updated_at: lastUpdatedAt,
            blocker_count: blockerCount,
          };
        })
        .sort((a, b) => {
          const tsA = a.last_updated_at || a.created_at || "";
          const tsB = b.last_updated_at || b.created_at || "";
          if (tsA !== tsB) return tsB.localeCompare(tsA);
          return a.full_name.localeCompare(b.full_name);
        });
    },

    async close() { },
  };
}