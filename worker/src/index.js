// Rocurity Store API on Cloudflare Workers + D1.
// Replaces the Val Town "store" val. Same routes, same JSON, so the web store, the
// Android app and the developer portal only need a new base URL.
//
//   GET    /stats                        -> { apps: { [id]: { rating, ratings, installs } } }
//   GET    /apps/:id                     -> { rating, ratings, installs, [mine, wishlisted when signed in] }
//   GET    /apps/:id/reviews?limit=5     -> { reviews: [{ name, stars, review }] }
//   PUT    /apps/:id/rating   {stars, review}   (signed in)
//   DELETE /apps/:id/rating                     (signed in)
//   POST   /apps/:id/install                    (signed in)
//   GET    /me/wishlist                  -> { apps: [id] }   (signed in)
//   PUT    /me/wishlist/:id   DELETE /me/wishlist/:id        (signed in)
//
// Sign-in is Curie ID: the Bearer token is checked against Curie ID's /oauth/userinfo.

const ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_REVIEW = 500;

const CORS = {
  "Access-Control-Allow-Origin": "*", // Bearer tokens, no cookies
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
};

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...CORS, ...extra },
  });

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---- Curie ID ----------------------------------------------------------------------------

// Per-isolate cache so a burst of requests from one person makes one userinfo call.
const sessions = new Map(); // token -> { exp, user }
const SESSION_TTL_MS = 60_000;

async function whoAmI(request, env) {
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
    username: String(u.preferred_username || ""),
  };
  if (sessions.size > 500) sessions.clear();
  sessions.set(token, { exp: Date.now() + SESSION_TTL_MS, user });
  return user;
}

async function requireUser(request, env) {
  const u = await whoAmI(request, env);
  if (!u) throw new HttpError(401, "Sign in with Curie ID first");
  return u;
}

// ---- helpers -----------------------------------------------------------------------------

function appId(raw) {
  let id;
  try {
    id = decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, "Bad app id");
  }
  if (!ID_RE.test(id)) throw new HttpError(400, "Bad app id");
  return id;
}

/** Is this app in the store? Fails open (true) if store.json cannot be read. */
async function appExists(env, id) {
  if (!env.STORE_JSON_URL) return true;
  try {
    const r = await fetch(env.STORE_JSON_URL, { cf: { cacheTtl: 300, cacheEverything: true } });
    if (!r.ok) return true;
    const s = await r.json();
    return Array.isArray(s.apps) ? s.apps.some((a) => a.id === id) : true;
  } catch {
    return true;
  }
}

const round1 = (n) => Math.round((n || 0) * 10) / 10;

async function statFor(env, id) {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n, AVG(stars) AS avg FROM ratings WHERE app_id = ?1").bind(id).first();
  const i = await env.DB.prepare("SELECT COUNT(*) AS n FROM installs WHERE app_id = ?1").bind(id).first();
  return { rating: round1(r.avg), ratings: r.n || 0, installs: i.n || 0 };
}

async function readBody(request) {
  const text = await request.text();
  if (text.length > 4096) throw new HttpError(413, "That is too large");
  try {
    const b = JSON.parse(text || "{}");
    return b && typeof b === "object" ? b : {};
  } catch {
    throw new HttpError(400, "Send JSON");
  }
}

// ---- routes ------------------------------------------------------------------------------

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method;
  let m;

  if (path === "/" && method === "GET") return json({ ok: true, service: "rocurity-store-api" });

  if (path === "/stats" && method === "GET") {
    const [rs, is] = await env.DB.batch([
      env.DB.prepare("SELECT app_id, COUNT(*) AS n, AVG(stars) AS avg FROM ratings GROUP BY app_id"),
      env.DB.prepare("SELECT app_id, COUNT(*) AS n FROM installs GROUP BY app_id"),
    ]);
    const apps = {};
    for (const r of rs.results) apps[r.app_id] = { rating: round1(r.avg), ratings: r.n, installs: 0 };
    for (const i of is.results) (apps[i.app_id] ||= { rating: 0, ratings: 0, installs: 0 }).installs = i.n;
    return json({ apps }, 200, { "Cache-Control": "public, max-age=30" });
  }

  if (path === "/me/wishlist" && method === "GET") {
    const u = await requireUser(request, env);
    const { results } = await env.DB.prepare("SELECT app_id FROM wishlist WHERE curie_id = ?1 ORDER BY created_at DESC").bind(u.id).all();
    return json({ apps: results.map((r) => r.app_id) });
  }

  if ((m = /^\/me\/wishlist\/([^/]+)$/.exec(path)) && (method === "PUT" || method === "DELETE")) {
    const u = await requireUser(request, env);
    const id = appId(m[1]);
    if (method === "PUT") {
      if (!(await appExists(env, id))) throw new HttpError(404, "That app is not in the store");
      await env.DB.prepare("INSERT OR IGNORE INTO wishlist (curie_id, app_id, created_at) VALUES (?1, ?2, ?3)").bind(u.id, id, Date.now()).run();
    } else {
      await env.DB.prepare("DELETE FROM wishlist WHERE curie_id = ?1 AND app_id = ?2").bind(u.id, id).run();
    }
    return json({ ok: true });
  }

  if ((m = /^\/apps\/([^/]+)$/.exec(path)) && method === "GET") {
    const id = appId(m[1]);
    const out = await statFor(env, id);
    const u = await whoAmI(request, env);
    if (u) {
      const mine = await env.DB.prepare("SELECT stars, review FROM ratings WHERE app_id = ?1 AND curie_id = ?2").bind(id, u.id).first();
      const wish = await env.DB.prepare("SELECT 1 AS x FROM wishlist WHERE curie_id = ?1 AND app_id = ?2").bind(u.id, id).first();
      out.mine = mine ? { stars: mine.stars, review: mine.review } : null;
      out.wishlisted = !!wish;
    }
    return json(out);
  }

  if ((m = /^\/apps\/([^/]+)\/reviews$/.exec(path)) && method === "GET") {
    const id = appId(m[1]);
    const limit = Math.min(50, Math.max(1, parseInt(url.searchParams.get("limit") || "5", 10) || 5));
    const { results } = await env.DB.prepare(
      "SELECT name, stars, review FROM ratings WHERE app_id = ?1 AND review != '' ORDER BY updated_at DESC LIMIT ?2"
    ).bind(id, limit).all();
    return json({ reviews: results.map((r) => ({ name: r.name || "Rocurity user", stars: r.stars, review: r.review })) });
  }

  if ((m = /^\/apps\/([^/]+)\/rating$/.exec(path)) && (method === "PUT" || method === "DELETE")) {
    const u = await requireUser(request, env);
    const id = appId(m[1]);
    if (method === "DELETE") {
      await env.DB.prepare("DELETE FROM ratings WHERE app_id = ?1 AND curie_id = ?2").bind(id, u.id).run();
      return json({ ok: true });
    }
    const b = await readBody(request);
    const stars = Number(b.stars);
    if (!Number.isInteger(stars) || stars < 1 || stars > 5) throw new HttpError(400, "Choose a star rating from 1 to 5");
    const review = String(b.review ?? "").trim().slice(0, MAX_REVIEW);
    if (!(await appExists(env, id))) throw new HttpError(404, "That app is not in the store");
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO ratings (app_id, curie_id, name, stars, review, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
       ON CONFLICT (app_id, curie_id) DO UPDATE SET name = ?3, stars = ?4, review = ?5, updated_at = ?6`
    ).bind(id, u.id, u.name, stars, review, now).run();
    return json({ ok: true });
  }

  if ((m = /^\/apps\/([^/]+)\/install$/.exec(path)) && method === "POST") {
    const u = await requireUser(request, env);
    const id = appId(m[1]);
    if (!(await appExists(env, id))) throw new HttpError(404, "That app is not in the store");
    await env.DB.prepare("INSERT OR IGNORE INTO installs (app_id, curie_id, created_at) VALUES (?1, ?2, ?3)").bind(id, u.id, Date.now()).run();
    return json({ ok: true });
  }

  throw new HttpError(404, "Not found");
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    try {
      return await route(request, env);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error("unhandled", e && e.stack ? e.stack : e);
      return json({ error: "Something went wrong" }, 500);
    }
  },
};
