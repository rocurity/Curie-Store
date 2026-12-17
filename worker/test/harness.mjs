// A complete fake world for the Worker: Curie ID, Backblaze B2, GitHub (repo contents, releases, dispatches).
import { Miniflare, Response } from "miniflare";
import { readFileSync } from "node:fs";

export const USERS = {
  "tok-alice-0000": { sub: "alice-id", name: "Alice", preferred_username: "alice" },
  "tok-bob-000000": { sub: "bob-id", name: "Bob", preferred_username: "bob" },
  "tok-carol-0000": { sub: "carol-id", name: "Carol", preferred_username: "carol" },
  "tok-dave-00000": { sub: "dave-id", name: "Dave", preferred_username: "dave" },
  "tok-admin-0000": { sub: "admin-id", name: "Admin", preferred_username: "boss" },
};

const sha = (n) => String(n).repeat(64).slice(0, 64);
export const CERT = sha("a");

export function newWorld() {
  const w = {
    b2: new Map(), // key -> Uint8Array
    store: {
      updated: "2026-01-01",
      apps: [
        { id: "app.curie.notes", name: "Curie Notes", owner: "alice-id", author: "alice", category: "productivity", description: "", icon: "", screenshots: [],
          latest: { version: "1.0", versionCode: 1, apkUrl: "x", sha256: sha("1"), certSha256: CERT, sizeBytes: 10 }, versions: [] },
        { id: "com.curie.hello", name: "Hello", author: "someone", category: "tools", description: "", icon: "", screenshots: [],
          latest: { version: "1.0", versionCode: 1, apkUrl: "y", sha256: sha("2"), certSha256: CERT, sizeBytes: 10 }, versions: [] },
      ],
    },
    storeSha: 1,
    releases: new Map(), // tag -> { id, tag_name, assets: [{id,name}] }
    nextId: 100,
    dispatches: [],
    workflows: ["upload-check.yml", "upload-publish.yml"],
    failStorePut: 0, // make the next N store.json saves fail with a GitHub error (500)
    conflictOnce: 0, // make the next N saves collide with a concurrent change (409)
  };

  const b2Handle = async (req) => {
    const u = new URL(req.url);
    const key = decodeURIComponent(u.pathname.replace(/^\/bkt\//, ""));
    if (!u.searchParams.get("X-Amz-Signature")) return new Response("denied", { status: 403 });
    if (req.method === "PUT") { w.b2.set(key, new Uint8Array(await req.arrayBuffer())); return new Response(null, { status: 200 }); }
    const have = w.b2.get(key);
    if (!have) return new Response("none", { status: 404 });
    if (req.method === "HEAD") return new Response(null, { status: 200, headers: { "content-length": String(have.length) } });
    if (req.method === "DELETE") { w.b2.delete(key); return new Response(null, { status: 204 }); }
    if (req.method === "GET") {
      const m = /bytes=(\d+)-(\d+)/.exec(req.headers.get("range") || "");
      return new Response(m ? have.slice(+m[1], +m[2] + 1) : have, { status: m ? 206 : 200 });
    }
    return new Response("?", { status: 400 });
  };

  const ghHandle = async (req) => {
    const u = new URL(req.url);
    const p = u.pathname, M = req.method;
    const R = "/repos/rocurity/Curie-Store";
    if (u.host === "uploads.github.com") {
      const rel = [...w.releases.values()].find((r) => p === `${R}/releases/${r.id}/assets`);
      if (!rel) return new Response("{}", { status: 404 });
      rel.assets.push({ id: w.nextId++, name: u.searchParams.get("name") });
      return Response.json({ ok: true }, { status: 201 });
    }
    if (p === R && M === "GET") return Response.json({ permissions: { push: true } });
    if (p === `${R}/contents/.github/workflows`) return Response.json(w.workflows.map((name) => ({ name })));
    if (p === `${R}/contents/store/store.json`) {
      if (M === "GET") return Response.json({ content: btoa(JSON.stringify(w.store)), sha: "s" + w.storeSha });
      if (M === "PUT") {
        const b = await req.json();
        if (w.failStorePut > 0) { w.failStorePut--; return new Response("{}", { status: 500 }); }
        if (w.conflictOnce > 0) { w.conflictOnce--; w.storeSha++; return new Response("{}", { status: 409 }); }
        if (b.sha !== "s" + w.storeSha) return new Response("{}", { status: 409 });
        w.store = JSON.parse(atob(b.content)); w.storeSha++;
        return Response.json({ ok: true });
      }
    }
    if (p === `${R}/dispatches` && M === "POST") { w.dispatches.push(await req.json()); return new Response(null, { status: 204 }); }
    let m;
    if ((m = /\/releases\/tags\/(.+)$/.exec(p)) && M === "GET") {
      const r = w.releases.get(decodeURIComponent(m[1]));
      return r ? Response.json(r) : new Response("{}", { status: 404 });
    }
    if (p === `${R}/releases` && M === "POST") {
      const b = await req.json();
      const r = { id: w.nextId++, tag_name: b.tag_name, assets: [] };
      w.releases.set(b.tag_name, r);
      return Response.json(r, { status: 201 });
    }
    if ((m = /\/releases\/(\d+)\/assets$/.exec(p)) && M === "GET") {
      const r = [...w.releases.values()].find((x) => x.id === +m[1]);
      return Response.json(r ? r.assets : []);
    }
    if ((m = /\/releases\/assets\/(\d+)$/.exec(p)) && M === "DELETE") {
      for (const r of w.releases.values()) r.assets = r.assets.filter((a) => a.id !== +m[1]);
      return new Response(null, { status: 204 });
    }
    if ((m = /\/releases\/(\d+)$/.exec(p)) && M === "DELETE") {
      for (const [t, r] of w.releases) if (r.id === +m[1]) w.releases.delete(t);
      return new Response(null, { status: 204 });
    }
    if (p.includes("/git/refs/tags/") && M === "DELETE") return new Response(null, { status: 204 });
    return new Response("unexpected github " + M + " " + p, { status: 500 });
  };

  const outbound = async (req) => {
    const u = new URL(req.url);
    if (u.host === "curie-id.test" && u.pathname === "/oauth/userinfo") {
      const t = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      return USERS[t] ? Response.json(USERS[t]) : new Response("{}", { status: 401 });
    }
    if (u.host === "curie-id.test") return Response.json({ ok: true });
    if (u.host === "store.test") return Response.json({ apps: w.store.apps.map((a) => ({ id: a.id })) });
    if (u.host === "b2.test") return b2Handle(req);
    if (u.host === "api.github.com" || u.host === "uploads.github.com") return ghHandle(req);
    return new Response("unexpected " + req.url, { status: 500 });
  };
  return { w, outbound, b2Handle };
}

export async function boot(extraBindings = {}) {
  const world = newWorld();
  const mf = new Miniflare({
    modules: true,
    scriptPath: "src/index.js",
    modulesRules: [{ type: "ESModule", include: ["**/*.js"] }],
    modulesRoot: "src",
    compatibilityDate: "2024-09-23",
    d1Databases: { DB: "test-db" },
    bindings: {
      CURIE_API: "https://curie-id.test",
      STORE_JSON_URL: "https://store.test/store.json",
      B2_ENDPOINT: "b2.test", B2_REGION: "us-west-004", B2_BUCKET: "bkt", B2_KEY_ID: "kid", B2_APP_KEY: "ksecret",
      GITHUB_TOKEN: "gh-token", INTERNAL_SECRET: "internal-secret-value", ADMINS: "admin-id",
      STORE_REPO: "rocurity/Curie-Store", STORE_FILE: "store/store.json", STORE_BRANCH: "main",
      STORE_SITE: "https://rocurity.github.io/Curie-Store/store/", REVIEW_NEW_DEVELOPERS: "true",
      ...extraBindings,
    },
    outboundService: world.outbound,
  });
  const db = await mf.getD1Database("DB");
  const schema = readFileSync("schema.sql", "utf8");
  for (const stmt of schema.split(/;\s*\n/).map((s) => s.replace(/^--.*$/gm, "").trim()).filter(Boolean)) await db.exec(stmt.replace(/\s+/g, " ") + ";");

  const call = async (method, path, { token, body, headers } = {}) => {
    const r = await mf.dispatchFetch("https://api.test" + path, {
      method,
      headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}), ...(headers || {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json().catch(() => ({})), headers: r.headers };
  };
  return { mf, db, call, ...world };
}

export function runner() {
  let n = 0;
  return {
    t: async (name, fn) => { await fn(); n++; console.log("  ok  " + name); },
    done: () => console.log(`\n${n} checks passed`),
  };
}
export { sha };
