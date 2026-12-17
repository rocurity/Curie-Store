// Shared by the store routes and the publish routes: errors, JSON replies, CORS, Curie ID sign-in check.

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const CORS = {
  "Access-Control-Allow-Origin": "*", // Bearer tokens, no cookies, so any page may call
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
};

export const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...CORS, ...extra },
  });

// Per-isolate cache so a burst of requests from one person makes one userinfo call.
const sessions = new Map(); // token -> { exp, user }
const SESSION_TTL_MS = 60_000;

/** The signed-in Curie ID account for this request, or null. Throws 503 if Curie ID is unreachable. */
export async function whoAmI(request, env) {
  const h = request.headers.get("Authorization") || "";
  const m = /^Bearer\s+(\S{10,4096})$/i.exec(h);
  if (!m) return null;
  const token = m[1];

  const hit = sessions.get(token);
  if (hit && hit.exp > Date.now()) return hit.user;
  sessions.delete(token);

  let r;
  try {
    r = await fetch(env.CURIE_API.replace(/\/+$/, "") + "/oauth/userinfo", {
      headers: { Authorization: "Bearer " + token, Accept: "application/json" },
    });
  } catch {
    throw new HttpError(503, "Curie ID is not reachable right now. Try again in a moment.");
  }
  if (r.status === 401 || r.status === 403) return null;
  if (!r.ok) throw new HttpError(503, "Curie ID is not reachable right now. Try again in a moment.");

  const u = await r.json().catch(() => ({}));
  if (!u || !u.sub) return null;
  const user = {
    id: String(u.sub),
    name: String(u.name || u.preferred_username || "Rocurity user").slice(0, 80),
    displayName: String(u.name || "").slice(0, 80),
    username: String(u.preferred_username || ""),
  };
  if (sessions.size > 500) sessions.clear();
  sessions.set(token, { exp: Date.now() + SESSION_TTL_MS, user });
  return user;
}

export async function requireUser(request, env) {
  const u = await whoAmI(request, env);
  if (!u) throw new HttpError(401, "Sign in with Curie ID first");
  return u;
}

export async function readBody(request, max = 4096) {
  const text = await request.text();
  if (text.length > max) throw new HttpError(413, "That is too large");
  try {
    const b = JSON.parse(text || "{}");
    return b && typeof b === "object" ? b : {};
  } catch {
    throw new HttpError(400, "Send JSON");
  }
}
