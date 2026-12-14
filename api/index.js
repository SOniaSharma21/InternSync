import { createApp } from "../server.js";

let app = null;

export default async function handler(req, res) {
  if (!app) {
    app = createApp();
  }
  await app.handleRequest(req, res);
}
