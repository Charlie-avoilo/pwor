/**
 * Vercel serverless entry. vercel.json rewrites all paths to /api.
 * Restores the client URL when the platform replaces req.url with the rewrite dest.
 */
import handleRequest from "../server.mjs";

function restoreClientUrl(req) {
  const candidates = [
    req.headers["x-forwarded-uri"],
    req.headers["x-url"],
    req.headers["x-invoke-path"],
  ];
  for (const raw of candidates) {
    if (typeof raw !== "string" || !raw.startsWith("/")) continue;
    // Ignore the rewrite destination itself.
    if (raw === "/api" || raw === "/api/" || raw.startsWith("/api?")) continue;
    req.url = raw;
    return;
  }
}

export default async function handler(req, res) {
  restoreClientUrl(req);
  return handleRequest(req, res);
}
