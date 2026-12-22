import { Readable } from "node:stream";

export function createTestClient(app) {
  let cookieJar = "";

  async function request(method, urlPath, bodyObj = null, rawBody = null) {
    const payload = rawBody !== null ? rawBody : bodyObj !== null ? JSON.stringify(bodyObj) : "";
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
    postRaw: (p, raw) => request("POST", p, null, raw),
    getCookie: () => cookieJar,
    setCookie: (c) => {
      cookieJar = c;
    },
    put: (p, b) => request("PUT", p, b),
    request: (method, p, b = null) => request(method, p, b),
    clearCookies: () => {
      cookieJar = "";
    },
  };
}

/**
 * Sign in as a mentor on a fresh client and issue an intern invite code.
 * Defaults to the seeded mentor (see tests/setup.js).
 */
export async function issueInvite(
  app,
  { username = "mentor_admin", password = process.env.MENTOR_PASSWORD, maxUses, label } = {}
) {
  const mentorClient = createTestClient(app);
  const login = await mentorClient.post("/api/mentor/login", { username, password });
  if (login.status !== 200) throw new Error(`mentor login failed in test helper: ${login.status}`);
  const res = await mentorClient.post("/api/mentor/invites", { maxUses, label });
  if (res.status !== 201) throw new Error(`invite creation failed in test helper: ${res.status}`);
  return res.json.invite.code;
}
