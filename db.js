import { MongoClient, ObjectId } from "mongodb";
import { hashPassword } from "./auth.js";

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

function toInternDto(doc) {
  if (!doc) return null;
  return {
    id: String(doc._id),
    intern_code: doc.intern_code,
    full_name: doc.full_name,
    track: doc.track || "General",
    password_hash: doc.password_hash,
    created_at: doc.created_at,
  };
}

function toMentorDto(doc) {
  if (!doc) return null;
  return {
    id: String(doc._id),
    username: doc.username,
    full_name: doc.full_name,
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

function getDefaultMentorSeed() {
  return {
    username: (process.env.MENTOR_USERNAME || "mentor_admin").trim(),
    password: process.env.MENTOR_PASSWORD || "Mentor@2026",
    fullName: (process.env.MENTOR_NAME || "Lead Mentor").trim(),
  };
}

/**
 * Create a MongoDB-backed store using cached connections for serverless environments (e.g. Vercel).
 */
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
        const client = new MongoClient(uri, {
          maxPoolSize: 10,
          serverSelectionTimeoutMS: 8000,
        });
        await client.connect();
        const db = client.db(dbName);

        const interns = db.collection("interns");
        const mentors = db.collection("mentors");
        const dailyLogs = db.collection("daily_logs");

        await Promise.all([
          interns.createIndex({ intern_code_lower: 1 }, { unique: true }),
          mentors.createIndex({ username_lower: 1 }, { unique: true }),
          dailyLogs.createIndex({ intern_id: 1, entered_at: -1 }),
        ]);

        const seed = getDefaultMentorSeed();
        const existingMentor = await mentors.findOne({
          username_lower: seed.username.toLowerCase(),
        });
        if (!existingMentor) {
          await mentors.insertOne({
            username: seed.username,
            username_lower: seed.username.toLowerCase(),
            full_name: seed.fullName,
            password_hash: hashPassword(seed.password),
            created_at: getLocalIsoTimestamp(),
          });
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

    async createIntern({ intern_code, full_name, track, password_hash, created_at }) {
      const db = await getDb();
      const doc = {
        intern_code,
        intern_code_lower: intern_code.toLowerCase(),
        full_name,
        track: track || "General",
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

    async createMentor({ username, full_name, password_hash, created_at }) {
      const db = await getDb();
      const doc = {
        username,
        username_lower: username.toLowerCase(),
        full_name,
        password_hash,
        created_at,
      };
      const res = await db.collection("mentors").insertOne(doc);
      return toMentorDto({ ...doc, _id: res.insertedId });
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

    async listInternSummaries() {
      const db = await getDb();
      const [internDocs, logAgg] = await Promise.all([
        db.collection("interns").find({}).toArray(),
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

  const seed = getDefaultMentorSeed();
  mentors.push({
    id: nextId(),
    username: seed.username,
    username_lower: seed.username.toLowerCase(),
    full_name: seed.fullName,
    password_hash: hashPassword(seed.password),
    created_at: getLocalIsoTimestamp(),
  });

  return {
    async findInternByCode(internCode) {
      const target = String(internCode || "").trim().toLowerCase();
      return interns.find((i) => i.intern_code.toLowerCase() === target) || null;
    },

    async findInternById(id) {
      return interns.find((i) => i.id === String(id)) || null;
    },

    async createIntern({ intern_code, full_name, track, password_hash, created_at }) {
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
        track: track || "General",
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

    async createMentor({ username, full_name, password_hash, created_at }) {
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
        password_hash,
        created_at,
      };
      mentors.push(doc);
      return { ...doc };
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

    async listInternSummaries() {
      return interns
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

    async close() {},
  };
}
