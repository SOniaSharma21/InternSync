// Loaded before every test file (see the "test" script). Test-only values.
import crypto from "node:crypto";

process.env.SESSION_SECRET = crypto.randomBytes(32).toString("hex");
process.env.MENTOR_USERNAME = "mentor_admin";
process.env.MENTOR_PASSWORD = crypto.randomBytes(12).toString("hex");
