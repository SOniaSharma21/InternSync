// Change an existing mentor's password:
//   NEW_MENTOR_PASSWORD=... node scripts/set-mentor-password.js <username>
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { MongoClient } from "mongodb";
import { hashPassword } from "../auth.js";

const envFile = fileURLToPath(new URL("../.env", import.meta.url));
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const username = String(process.argv[2] || "").trim().toLowerCase();
const password = process.env.NEW_MENTOR_PASSWORD || "";
const uri = process.env.MONGODB_URI;

if (!username || !uri || password.trim().length < 8) {
  console.error("Need a username argument, MONGODB_URI, and NEW_MENTOR_PASSWORD (8+ characters).");
  process.exit(1);
}

const client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
try {
  await client.connect();
  const db = client.db(process.env.MONGODB_DB_NAME || "internsync");
  const mentor = await db.collection("mentors").findOne({ username_lower: username });
  if (!mentor) {
    console.log(`No mentor '${username}' in database '${db.databaseName}'. Nothing changed.`);
  } else {
    await db
      .collection("mentors")
      .updateOne({ _id: mentor._id }, { $set: { password_hash: hashPassword(password) } });
    const mentorId = String(mentor._id);
    const interns = await db.collection("interns").countDocuments({ mentor_id: mentorId });
    const invites = await db.collection("invite_codes").countDocuments({
      mentor_id: mentorId,
      revoked: false,
      $expr: { $lt: ["$uses", "$max_uses"] },
    });
    console.log(`Password changed for '${mentor.username}'.`);
    console.log(`Check this account: ${interns} intern(s), ${invites} active invite code(s).`);
  }
} finally {
  await client.close();
}
