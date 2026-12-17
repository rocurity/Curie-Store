// Rocurity Store publish engine on Cloudflare Workers + D1.
// The routes and JSON are what the developer console, the checker and the publisher expect.
//
//   Developers (Curie ID sign-in):
//     POST /uploads  POST /uploads/:id/complete  GET /uploads/:id
//     POST /submissions  GET /submissions[?all=1]  GET /submissions/:id  POST /submissions/:id/retry
//     POST /submissions/:id/approve|reject   (store admins)
//     GET /apps[?all=1]  PATCH|DELETE /apps/:id  POST /apps/:id/media  PUT /apps/:id/screenshots  DELETE /apps/:id/versions/:code
//     GET /selftest   (store admins)
//   GitHub checker + publisher (X-Internal-Secret):
//     GET /internal/selftest  GET /internal/submissions/:id[/publish]  POST /internal/submissions/:id/(status|result|published)
//
// Files go from the browser straight to a PRIVATE Backblaze B2 bucket with short-lived signed links.
// A read-only GitHub job checks the APK, a second job moves it into a public GitHub Release, and this
// Worker lists the app in store/store.json. Temporary files in Backblaze are then deleted.
//
// Settings: see wrangler.toml and MIGRATION.md.
import { HttpError, json, requireUser } from "./common.js";

let E = {}; // the Worker's env for the current request (same values for every request)
const env = (k, d = "") => (E[k] != null && E[k] !== "" ? String(E[k]) : d);
const num = (k, d) => Number(env(k)) || d;
const DB = () => E.DB;
const all = async (sql, ...args) => (await DB().prepare(sql).bind(...args).all()).results;
const one = (sql, ...args) => DB().prepare(sql).bind(...args).first();
const run = (sql, ...args) => DB().prepare(sql).bind(...args).run();

const STORE_REPO = () => env("STORE_REPO", "rocurity/Curie-Store");
const STORE_FILE = () => env("STORE_FILE", "store/store.json");
const BRANCH = () => env("STORE_BRANCH", "main");
const STORE_SITE = () => env("STORE_SITE", "https://rocurity.github.io/Curie-Store/store/").replace(/\/?$/, "/");
const CURIE_API = () => env("CURIE_API").replace(/\/+$/, "");
const reviewOn = () => env("REVIEW_NEW_DEVELOPERS", "true").toLowerCase() !== "false";
const admins = () => env("ADMINS").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);

const MB = 1024 * 1024, HOUR = 3_600_000, DAY = 86_400_000;
const LIMITS = { apk: 150 * MB, icon: 1 * MB, shot: 3 * MB };
const MAX_SHOTS = 5;
const CATEGORIES = ["tools", "productivity", "media", "games", "social", "education", "security"];
const APP_ID_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/;
const IMAGE_TYPES = { "image/png": [".png"], "image/jpeg": [".jpg", ".jpeg"], "image/webp": [".webp"] };

// ---------- small helpers ----------
const clean = (s, max) => String(s ?? "").replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, "").trim().slice(0, max);
const safeName = (n) => n.replace(/[^A-Za-z0-9._-]/g, "_").replace(/\.{2,}/g, ".").replace(/^\.+/, "").slice(-80) || "file";
function toBase64(bytes) {
  let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
const fromBase64 = (b) => Uint8Array.from(atob(b.replace(/\n/g, "")), (c) => c.charCodeAt(0));
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
function magicOk(kind, b) {
  if (kind === "apk") return b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04; // zip
  const png = b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
  const jpg = b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  const webp = b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45;
  return png || jpg || webp;
}
async function readJson(req) {
  const t = await req.text();
  if (t.length > 300_000) throw new HttpError(413, "Request too large");
  try { return t ? JSON.parse(t) : {}; } catch { throw new HttpError(400, "Invalid JSON"); }
}

// ---------- AWS Signature V4 (query-string signing) for Backblaze B2's S3 API ----------
const enc = new TextEncoder();
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha256hex = async (s) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
async function hmac(key, msg) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(msg));
}
const rfc3986 = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
export const encodeKey = (key) => key.split("/").map(rfc3986).join("/");

export async function presign(o) {
  const now = o.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = amzDate.slice(0, 8), scope = `${day}/${o.region}/s3/aws4_request`;
  const q = {
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256", "X-Amz-Credential": `${o.keyId}/${scope}`, "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(o.expires), "X-Amz-SignedHeaders": "host",
  };
  const query = Object.keys(q).sort().map((k) => `${rfc3986(k)}=${rfc3986(q[k])}`).join("&");
  const canonical = [o.method, o.path, query, `host:${o.host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256hex(canonical)].join("\n");
  let k = enc.encode("AWS4" + o.secret);
  for (const part of [day, o.region, "s3", "aws4_request"]) k = await hmac(k, part);
  return `https://${o.host}${o.path}?${query}&X-Amz-Signature=${hex(await hmac(k, toSign))}`;
}


// ---------- Backblaze B2 ----------
const b2 = () => ({ host: env("B2_ENDPOINT"), region: env("B2_REGION"), bucket: env("B2_BUCKET"), keyId: env("B2_KEY_ID"), secret: env("B2_APP_KEY") });
const storageReady = () => Object.values(b2()).every(Boolean);
const signedUrl = (method, key, expires = 900) => {
  const c = b2();
  return presign({ method, host: c.host, path: `/${c.bucket}/${encodeKey(key)}`, region: c.region, keyId: c.keyId, secret: c.secret, expires });
};
async function headObject(key) {
  const r = await fetch(await signedUrl("HEAD", key, 120), { method: "HEAD" });
  if (r.status === 404 || r.status === 403) return null;
  if (!r.ok) throw new HttpError(502, "File storage is unavailable. Try again");
  return Number(r.headers.get("content-length") || 0);
}
async function readStart(key) {
  const r = await fetch(await signedUrl("GET", key, 120), { headers: { Range: "bytes=0-15" } });
  if (!r.ok) throw new HttpError(502, "File storage is unavailable. Try again");
  return new Uint8Array(await r.arrayBuffer());
}
const deleteObject = async (key) => { try { await fetch(await signedUrl("DELETE", key, 120), { method: "DELETE" }); } catch { /* best effort */ } };
async function getBytes(key) {
  const r = await fetch(await signedUrl("GET", key, 300));
  if (!r.ok) throw new HttpError(502, "File storage is unavailable. Try again");
  return new Uint8Array(await r.arrayBuffer());
}

// ---------- GitHub: the app list, public releases, and the wake-up call for the checker ----------
async function ghApi(method, path, body) {
  return fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env("GITHUB_TOKEN")}`, Accept: "application/vnd.github+json", "User-Agent": "rocurity-store-publish",
      "X-GitHub-Api-Version": "2022-11-28", ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}
async function readStore() {
  const r = await ghApi("GET", `/repos/${STORE_REPO()}/contents/${STORE_FILE()}?ref=${BRANCH()}`);
  if (!r.ok) throw new HttpError(502, "The store list is unavailable. Try again");
  const j = await r.json();
  return { data: JSON.parse(new TextDecoder().decode(fromBase64(j.content))), sha: j.sha };
}
/** Change the app list safely: if someone else saved at the same moment, read again and retry. */
async function mutateStore(message, fn) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { data, sha } = await readStore();
    fn(data);
    data.updated = new Date().toISOString().slice(0, 10);
    const content = toBase64(new TextEncoder().encode(JSON.stringify(data, null, 2) + "\n"));
    const r = await ghApi("PUT", `/repos/${STORE_REPO()}/contents/${STORE_FILE()}`, { message, content, sha, branch: BRANCH() });
    if (r.ok) return data;
    if (r.status !== 409 && r.status !== 422) throw new HttpError(502, "Could not save to the store. Try again");
  }
  throw new HttpError(503, "The store is busy. Try again in a moment");
}
async function getRelease(tag) {
  const r = await ghApi("GET", `/repos/${STORE_REPO()}/releases/tags/${encodeURIComponent(tag)}`);
  if (r.status === 404) return null;
  if (!r.ok) throw new HttpError(502, "File storage is unavailable. Try again");
  return await r.json();
}
async function ensureRelease(tag, name, body) {
  const have = await getRelease(tag);
  if (have) return have;
  const r = await ghApi("POST", `/repos/${STORE_REPO()}/releases`, { tag_name: tag, name, body, target_commitish: BRANCH() });
  if (!r.ok) throw new HttpError(502, "File storage is unavailable. Try again");
  return await r.json();
}
async function uploadAsset(release, name, bytes, type) {
  const r = await fetch(`https://uploads.github.com/repos/${STORE_REPO()}/releases/${release.id}/assets?name=${encodeURIComponent(name)}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env("GITHUB_TOKEN")}`, Accept: "application/vnd.github+json", "Content-Type": type, "User-Agent": "rocurity-store-publish" },
    body: bytes,
  });
  if (!r.ok) throw new HttpError(502, "File storage is unavailable. Try again");
  return await r.json();
}
const appTag = (id) => `app-${id}`;
const relPrefix = (id) => `https://github.com/${STORE_REPO()}/releases/download/${appTag(id)}/`;
const relUrl = (id, name) => relPrefix(id) + encodeURIComponent(name);
/** If a link is one of OUR release downloads, say which release and file it is. */
function parseRelUrl(u) {
  if (typeof u !== "string") return null;
  const base = `https://github.com/${STORE_REPO()}/releases/download/`;
  if (!u.startsWith(base)) return null;
  const parts = u.slice(base.length).split("/");
  if (parts.length !== 2 || !parts[0].startsWith("app-")) return null;
  try { return { tag: parts[0], name: decodeURIComponent(parts[1]) }; } catch { return null; }
}
async function deleteAssetByUrl(u) {
  const p = parseRelUrl(u);
  if (!p) return; // not ours (for example a GitHub-era app): never touched
  const rel = await getRelease(p.tag);
  if (!rel) return;
  const assets = await ghApi("GET", `/repos/${STORE_REPO()}/releases/${rel.id}/assets?per_page=100`).then((r) => r.json()).catch(() => []);
  const hit = assets.find((a) => a.name === p.name);
  if (hit) await ghApi("DELETE", `/repos/${STORE_REPO()}/releases/assets/${hit.id}`).catch(() => null);
}
async function deleteAppRelease(id) {
  const rel = await getRelease(appTag(id));
  if (!rel) return;
  await ghApi("DELETE", `/repos/${STORE_REPO()}/releases/${rel.id}`);
  await ghApi("DELETE", `/repos/${STORE_REPO()}/git/refs/tags/${encodeURIComponent(appTag(id))}`);
}
const dispatch = (event, id) =>
  ghApi("POST", `/repos/${STORE_REPO()}/dispatches`, { event_type: event, client_payload: { id } }).catch(() => null);

// ---------- limits ----------
/** A counter per time window. Refuses once it goes over `max`; a refused request costs nothing. */
async function budget(key, windowMs, add, max, msg) {
  const bucket = Math.floor(Date.now() / windowMs), expires = (bucket + 2) * windowMs;
  await run(`INSERT INTO budgets (key,bucket,n,expires_at) VALUES (?,?,?,?) ON CONFLICT(key,bucket) DO UPDATE SET n = n + ?`, key, bucket, add, expires, add);
  const r = await one(`SELECT n FROM budgets WHERE key=? AND bucket=?`, key, bucket);
  if (Number(r.n) > max) {
    await run(`UPDATE budgets SET n = n - ? WHERE key=? AND bucket=?`, add, key, bucket);
    throw new HttpError(429, msg);
  }
  if (Math.random() < 0.02) await run(`DELETE FROM budgets WHERE expires_at < ?`, Date.now());
}
/** Calls that use the store owner's GitHub token are counted per person and for everyone. */
async function ghCost(u, calls) {
  await budget(`gh:${u.curieId}`, HOUR, calls, num("GH_CALLS_PER_USER_HOUR", 400), "You have made a lot of changes in the last hour. Try again later");
  await budget("gh:all", HOUR, calls, num("GH_CALLS_ALL_HOUR", 2500), "The store is very busy right now. Try again in a few minutes");
}

// ---------- housekeeping ----------
const STALL_MS = 15 * 60_000;
let lastSweep = 0;
/** Nothing may wait forever. A job that has not moved for 15 minutes is started again (twice); after that it is failed with a clear message. */
async function sweepStuck(force = false) {
  if (!force && Date.now() - lastSweep < num("SWEEP_EVERY_MS", 60_000)) return;
  lastSweep = Date.now();
  const rows = await all(`SELECT * FROM submissions WHERE status IN ('queued','checking','publishing') AND updated_at < ? ORDER BY updated_at LIMIT 5`, Date.now() - STALL_MS);
  for (const s of rows) {
    if (Number(s.tries) < 2) {
      const r = await dispatch(s.status === "publishing" ? "publish" : "upload", String(s.id));
      await run(`UPDATE submissions SET tries = tries + 1, updated_at = ?, message = ? WHERE id = ?`,
        Date.now(), r && r.ok ? "Taking longer than usual. Trying again…" : "Waiting for GitHub to start the job", s.id);
    } else {
      if (s.status === "publishing" && s.kind === "new" && APP_ID_RE.test(String(s.app_id))) {
        const listed = (await readStore().catch(() => ({ data: { apps: [] } }))).data.apps.some((a) => a.id === s.app_id);
        if (!listed) await deleteAppRelease(String(s.app_id)).catch(() => null); // remove half-published files
      }
      await failSubmission(s, s.status === "publishing" ? "Publishing did not finish. Please upload again, or tell the store owner." : "The check did not finish. Please upload again, or tell the store owner.");
    }
  }
}
/** Delete files from uploads that were never finished or never used (older than a day). */
async function cleanupStale() {
  const old = await all(
    `SELECT u.id, u.key FROM uploads u WHERE u.created_at < ? AND u.status IN ('pending','done') AND NOT EXISTS (
       SELECT 1 FROM submissions s WHERE s.status IN ('queued','checking','review','publishing')
         AND (s.apk_upload = u.id OR s.icon_upload = u.id OR s.shot_uploads LIKE '%' || u.id || '%')) LIMIT 5`, Date.now() - DAY);
  for (const r of old) {
    await deleteObject(String(r.key));
    await run(`DELETE FROM uploads WHERE id=?`, r.id);
  }
}
/** The cron entry point. */
export async function sweep(e) {
  E = e;
  if (!storageReady() || !env("GITHUB_TOKEN")) return;
  await sweepStuck(true);
  await cleanupStale();
}
async function discardFiles(ids) {
  for (const id of ids.filter(Boolean)) {
    const r = await one(`SELECT key FROM uploads WHERE id=? AND status <> 'used'`, id);
    if (r) { await deleteObject(String(r.key)); await run(`DELETE FROM uploads WHERE id=?`, id); }
  }
}
const imgExt = (filename) => (filename.toLowerCase().match(/\.(png|jpe?g|webp)$/)?.[1] || "png").replace("jpeg", "jpg");
const mimeFor = (ext) => ({ png: "image/png", jpg: "image/jpeg", webp: "image/webp", apk: "application/vnd.android.package-archive" })[ext] || "application/octet-stream";
const submissionUploads = (s) => [String(s.apk_upload), String(s.icon_upload || ""), ...JSON.parse(String(s.shot_uploads || "[]"))];

// ---------- Curie ID ----------
/** The signed-in person as the publish rules see them. Admins are listed in ADMINS (Curie IDs or usernames). */
async function authenticate(req) {
  const u = await requireUser(req, E);
  const admin = admins().includes(u.id.toLowerCase()) || (!!u.username && admins().includes(u.username.toLowerCase()));
  return { curieId: u.id, username: u.username, displayName: u.displayName, admin };
}

// ---------- app list helpers ----------
const canEdit = (u, app) => u.admin || (!!app.owner && app.owner === u.curieId);
const resolve = (u) => (!u ? "" : u.startsWith("http") ? u : STORE_SITE() + u);
const versionsOf = (a) => (a.versions && a.versions.length ? a.versions : [a.latest]);
const appView = (a, u) => ({
  id: a.id, name: a.name, author: a.author, category: a.category, description: a.description || "", owner: a.owner || "",
  iconUrl: resolve(a.icon), screenshots: (a.screenshots || []).map(resolve), latest: a.latest, versions: versionsOf(a),
  debug: !!a.debug, canEdit: canEdit(u, a), legacy: !a.owner,
});
async function loadApp(u, id) {
  const { data } = await readStore();
  const app = data.apps.find((a) => a.id === id);
  if (!app) throw new HttpError(404, "App not found");
  if (!canEdit(u, app)) throw new HttpError(403, "This is not your app");
  return app;
}
const reviewInfo = (b) => ({
  appId: b.appId, version: b.version.version, versionCode: b.version.versionCode, sizeBytes: b.version.sizeBytes,
  permissions: b.version.permissions || [], certSha256: b.version.certSha256, debug: !!b.version.debug,
});
const subRow = (r, admin = false) => ({
  id: String(r.id), kind: String(r.kind), targetApp: String(r.target_app), status: String(r.status), message: String(r.message),
  name: String(r.name), category: String(r.category), description: String(r.description), notes: String(r.notes),
  appId: String(r.app_id), createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
  ...(admin && r.status === "review" && r.result_json ? { review: reviewInfo(JSON.parse(String(r.result_json))) } : {}),
  ...(admin ? { owner: String(r.curie_id), username: String(r.username) } : {}),
});
async function doneUpload(u, id, kind) {
  const up = await one(`SELECT * FROM uploads WHERE id=? AND curie_id=?`, String(id), u.curieId);
  if (!up || up.kind !== kind || up.status !== "done") throw new HttpError(400, "A file was not uploaded correctly. Upload it again");
  return up;
}
function validateResult(b) {
  const v = b.version || {};
  const bad = !APP_ID_RE.test(String(b.appId || "")) || !Number.isInteger(v.versionCode) || v.versionCode < 0 || !/^[0-9a-f]{64}$/.test(String(v.certSha256 || "")) ||
    !/^[0-9a-f]{64}$/.test(String(v.sha256 || "")) || !String(v.version || "") || String(v.version).length > 60 || !Number.isFinite(Number(v.sizeBytes)) ||
    (v.permissions !== undefined && !Array.isArray(v.permissions)) || (b.iconBase64 && String(b.iconBase64).length > 200_000);
  if (bad) throw new HttpError(400, "The checker sent an invalid result");
}
const rowOf = (id) => one(`SELECT * FROM uploads WHERE id=?`, id);
/** The names the files get in the app's public release. Decided here, so the publisher can never choose a link. */
async function plannedFiles(s, b) {
  const appId = String(b.appId), v = b.version, tag8 = String(s.id).slice(0, 8);
  const files = [{ role: "apk", name: `${appId}-${v.versionCode}.apk`, uploadId: String(s.apk_upload) }];
  if (s.kind === "new") {
    if (s.icon_upload) { const r = await rowOf(String(s.icon_upload)); if (r) files.push({ role: "icon", name: `icon-${tag8}.${imgExt(String(r.filename))}`, uploadId: String(s.icon_upload) }); }
    else if (b.iconBase64) files.push({ role: "icon", name: `icon-${tag8}.png`, inlineBase64: String(b.iconBase64) });
    let i = 0;
    for (const id of JSON.parse(String(s.shot_uploads || "[]"))) { const r = await rowOf(id); if (r) files.push({ role: "shot", name: `shot-${tag8}-${++i}.${imgExt(String(r.filename))}`, uploadId: id }); }
  }
  return files;
}
/** Check a result against the current app list WITHOUT changing anything. Throws HttpError with the reason. */
function checkRules(data, s, b) {
  const v = b.version, appId = String(b.appId);
  const isAdminSub = admins().includes(String(s.curie_id).toLowerCase());
  const app = data.apps.find((a) => a.id === appId);
  if (s.kind === "version" && (!app || appId !== s.target_app)) throw new HttpError(409, "This file is not a new version of that app");
  if (s.kind === "new" && app && !(isAdminSub || (app.owner && app.owner === s.curie_id))) throw new HttpError(403, "This app already belongs to someone else");
  if (app && !(isAdminSub || (app.owner && app.owner === s.curie_id))) throw new HttpError(403, "This app already belongs to someone else");
  if (app && v.versionCode <= app.latest.versionCode) throw new HttpError(409, `The version code must increase (the store has ${app.latest.versionCode})`);
  if (app && app.latest.certSha256 !== v.certSha256) throw new HttpError(409, "The signing key changed. Updates must use the same key as the first release");
  return app;
}
async function failSubmission(s, msg) {
  await run(`UPDATE submissions SET status='failed', message=?, result_json='', updated_at=? WHERE id=?`, msg, Date.now(), s.id);
  await discardFiles(submissionUploads(s));
}
/** The files are now in the app's public release. List the app (or the new version) and clean up. */
async function applyResult(s, b) {
  const v = b.version, appId = String(b.appId);
  const planned = await plannedFiles(s, b);
  const urlOf = (role) => planned.filter((f) => f.role === role).map((f) => relUrl(appId, f.name));
  try {
    await mutateStore(`Publish ${appId} ${v.version}`, (data) => {
      let app = checkRules(data, s, b);
      const ver = {
        version: String(v.version), versionCode: v.versionCode, apkUrl: urlOf("apk")[0], sha256: String(v.sha256), certSha256: String(v.certSha256),
        sizeBytes: Number(v.sizeBytes), permissions: (v.permissions || []).map(String).slice(0, 100), notes: clean(s.notes, 500),
        date: new Date().toISOString().slice(0, 10), ...(v.debug ? { debug: true } : {}),
      };
      if (!app) {
        app = {
          id: appId, name: clean(s.name, 60) || clean(b.label, 60) || appId, author: String(s.username || s.display_name || "Rocurity developer"),
          owner: String(s.curie_id), repo: "", description: clean(s.description, 160), category: String(s.category),
          icon: urlOf("icon")[0] || "", screenshots: urlOf("shot"), latest: ver, versions: [ver], source: "upload",
        };
        data.apps.push(app);
      } else {
        app.versions = [ver, ...versionsOf(app).filter((x) => x.versionCode !== ver.versionCode)];
        app.latest = ver;
      }
      if (v.debug) app.debug = true; else delete app.debug;
    });
  } catch (e) {
    // The files are already public: take them back down so nothing is left behind
    if (s.kind === "new") await deleteAppRelease(appId).catch(() => null);
    else for (const f of planned) await deleteAssetByUrl(relUrl(appId, f.name));
    await failSubmission(s, e instanceof HttpError ? e.message : "Could not save to the store");
    throw e;
  }
  await discardFiles(submissionUploads(s));
  await run(`UPDATE submissions SET status='live', message='Live', app_id=?, result_json='', updated_at=? WHERE id=?`, appId, Date.now(), s.id);
}
/** After the checker approved the file: wait for review, or start publishing. */
async function afterCheck(s, b, needsReview) {
  if (needsReview) {
    await run(`UPDATE submissions SET status='review', message='Waiting for the store owner to approve', result_json=?, app_id=?, updated_at=? WHERE id=?`, JSON.stringify(b), String(b.appId), Date.now(), s.id);
    return "review";
  }
  await run(`UPDATE submissions SET status='publishing', message='Publishing', result_json=?, app_id=?, updated_at=? WHERE id=?`, JSON.stringify(b), String(b.appId), Date.now(), s.id);
  const r = await dispatch("publish", String(s.id));
  if (!r || !r.ok) await run(`UPDATE submissions SET message=? WHERE id=?`, "Waiting for the publisher to start", s.id);
  return "publishing";
}

/** Checks every connection for real and says what is wrong in plain words. Never shows a secret. */
async function selfTest() {
  const out = [];
  const add = (name, ok, detail = "") => out.push({ name, ok, detail });
  const key = `selftest/${crypto.randomUUID()}.txt`;
  try {
    const put = await fetch(await signedUrl("PUT", key, 120), { method: "PUT", body: enc.encode("hello") });
    add("Backblaze: save a file", put.ok, put.ok ? "" : `Backblaze answered ${put.status}. Check B2_ENDPOINT, B2_REGION, B2_BUCKET, and that the key is allowed to write to this bucket`);
    if (put.ok) {
      add("Backblaze: find it again", (await headObject(key)) === 5);
      const dl = await fetch(await signedUrl("GET", key, 120));
      add("Backblaze: download it with a signed link", dl.ok && (await dl.text()) === "hello");
      const c = b2();
      const anon = await fetch(`https://${c.host}/${c.bucket}/${encodeKey(key)}`);
      add("Backblaze: bucket is private", anon.status === 403 || anon.status === 401, anon.ok ? "Anyone can download from this bucket. It should be set to Private" : "");
      await deleteObject(key);
      add("Backblaze: delete it", (await headObject(key)) === null);
    }
  } catch { add("Backblaze: connect", false, "Could not reach Backblaze. Check B2_ENDPOINT"); }
  try {
    const r = await ghApi("GET", `/repos/${STORE_REPO()}`);
    add("GitHub: reach the store repo", r.ok, r.ok ? "" : `GitHub answered ${r.status}. Check that GITHUB_TOKEN covers ${STORE_REPO()}`);
    if (r.ok) { const j = await r.json().catch(() => ({})); const w = j.permissions ? j.permissions.push === true : true; add("GitHub: token may write", w, w ? "" : "Set Contents to Read and write on the token"); }
  } catch { add("GitHub: reach the store repo", false, "Could not reach GitHub"); }
  try {
    const r = await ghApi("GET", `/repos/${STORE_REPO()}/contents/.github/workflows?ref=${BRANCH()}`);
    const names = r.ok ? (await r.json()).map((f) => String(f.name)) : [];
    for (const f of ["upload-check.yml", "upload-publish.yml"]) add(`GitHub: ${f} is installed`, names.includes(f), names.includes(f) ? "" : `Add ${f} to .github/workflows in the store repo. Without it, uploads wait forever`);
  } catch { add("GitHub: workflows are installed", false, "Could not look at .github/workflows"); }
  try { await readStore(); add("GitHub: read the app list", true); } catch { add("GitHub: read the app list", false, `Could not read ${STORE_FILE()} on ${BRANCH()}`); }
  try { add("Curie ID: reachable", (await fetch(`${CURIE_API()}/`)).ok); } catch { add("Curie ID: reachable", false, "Could not reach Curie ID"); }
  add("Settings", true, `${reviewOn() ? "A developer's first app waits for approval" : "Every app is published at once"}; ${admins().length} admin(s) set`);
  return { ok: out.every((x) => x.ok), checks: out };
}

// ---------- routes ----------
const APP_PATH = /^\/apps\/([A-Za-z0-9._]+)(?:\/(media|screenshots|versions)(?:\/(\d+))?)?$/;
const INTERNAL_PATH = /^\/internal\/submissions\/([\w-]+)(?:\/(status|result|publish|published))?$/;

/** Returns a Response for publish routes, or null when the path is not one of them. */
export async function handlePublish(request, e, url, path) {
  const M = request.method;
  const isInternal = path === "/internal/selftest" || INTERNAL_PATH.test(path);
  const known = isInternal || path === "/selftest" || path === "/uploads" || /^\/uploads\/[\w-]+(\/complete)?$/.test(path) ||
    path === "/submissions" || /^\/submissions\/[\w-]+(\/(retry|approve|reject))?$/.test(path) ||
    (path === "/apps" && M === "GET") || (APP_PATH.test(path) && path !== "/apps" && M !== "GET");
  if (!known) return null;

  E = e;
  const send = json;
  const configured = storageReady() && !!env("GITHUB_TOKEN") && !!env("INTERNAL_SECRET");
  if (!configured) throw new HttpError(503, "Publishing is not set up yet");

  if (M === "GET" && path === "/internal/selftest") {
    if (!safeEqual(request.headers.get("x-internal-secret") || "", env("INTERNAL_SECRET"))) throw new HttpError(401, "Not allowed");
    return send(await selfTest());
  }

  // ===== for the checker and the publisher on GitHub (shared secret) =====
  const internal = path.match(INTERNAL_PATH);
  if (internal) {
    if (!safeEqual(request.headers.get("x-internal-secret") || "", env("INTERNAL_SECRET"))) throw new HttpError(401, "Not allowed");
    const id = internal[1], act = internal[2] || "";
    const s = await one(`SELECT * FROM submissions WHERE id=?`, id);
    if (!s) throw new HttpError(404, "Not found");
    const isAdminSub = admins().includes(String(s.curie_id).toLowerCase());

    // the checker asks what to look at (a short-lived private download link)
    if (M === "GET" && !act) {
      const apk = await rowOf(String(s.apk_upload));
      return send({
        id, kind: s.kind, targetApp: s.target_app, curieId: s.curie_id, status: s.status, admin: isAdminSub,
        apk: apk ? { filename: String(apk.filename), size: Number(apk.size), downloadUrl: await signedUrl("GET", String(apk.key), 1800) } : null,
      });
    }
    if (M === "POST" && act === "status") {
      const b = await readJson(request);
      const status = ["checking", "failed"].includes(b.status) ? b.status : "failed";
      if (status === "failed") await failSubmission(s, clean(b.message, 500));
      else await run(`UPDATE submissions SET status=?, message=?, updated_at=? WHERE id=?`, status, clean(b.message, 500), Date.now(), id);
      return send({ ok: true });
    }
    // the checker reports facts about the APK
    if (M === "POST" && act === "result") {
      if (!["queued", "checking"].includes(String(s.status))) throw new HttpError(409, "This upload is not waiting for a check");
      const b = await readJson(request);
      validateResult(b);
      const store = (await readStore()).data;
      try { checkRules(store, s, b); } catch (err) { if (err instanceof HttpError) await failSubmission(s, err.message); throw err; }
      const hasApp = store.apps.some((a) => a.owner === s.curie_id);
      const status = await afterCheck(s, b, reviewOn() && s.kind === "new" && !isAdminSub && !hasApp);
      return send({ ok: true, status });
    }
    // the publisher asks which files to move into the public release
    if (M === "GET" && act === "publish") {
      if (s.status !== "publishing") throw new HttpError(409, "This upload is not ready to publish");
      const b = JSON.parse(String(s.result_json));
      const files = [];
      for (const f of await plannedFiles(s, b)) {
        if (f.inlineBase64) { files.push({ role: f.role, name: f.name, inlineBase64: f.inlineBase64 }); continue; }
        const r = await rowOf(f.uploadId);
        if (r) files.push({ role: f.role, name: f.name, size: Number(r.size), downloadUrl: await signedUrl("GET", String(r.key), 1800) });
      }
      return send({ id, appId: b.appId, tag: appTag(String(b.appId)), appName: clean(s.name, 60) || String(b.label || b.appId), kind: s.kind, sha256: b.version.sha256, files });
    }
    // the publisher says the files are in the public release
    if (M === "POST" && act === "published") {
      if (s.status !== "publishing") throw new HttpError(409, "This upload is not ready to publish");
      const sent = await readJson(request), b = JSON.parse(String(s.result_json));
      if (sent.sha256 !== b.version.sha256) {
        await deleteAppRelease(String(b.appId)).catch(() => null);
        await failSubmission(s, "The file changed while it was being published. Please upload it again");
        throw new HttpError(409, "The published file does not match the checked file");
      }
      await applyResult(s, b);
      return send({ ok: true, status: "live" });
    }
    throw new HttpError(404, "Not found");
  }

  // ===== for developers (Curie ID) =====
  const user = await authenticate(request);
  await budget(`u:${user.curieId}`, 60_000, 1, 150, "Too many requests. Slow down.");

  if (M === "GET" && path === "/selftest") {
    if (!user.admin) throw new HttpError(403, "Only the store owner can do this");
    return send(await selfTest());
  }

  // ----- files go straight to Backblaze with a short-lived upload link -----
  if (M === "POST" && path === "/uploads") {
    const b = await readJson(request);
    const kind = String(b.kind), size = Number(b.size), name = safeName(String(b.filename || "file"));
    if (!(kind in LIMITS)) throw new HttpError(400, "Unknown file type");
    if (!Number.isInteger(size) || size <= 0) throw new HttpError(400, "Missing file size");
    const limit = LIMITS[kind];
    if (size > limit) throw new HttpError(400, `That file is too large (limit ${Math.round(limit / MB)} MB)`);
    if (kind === "apk" && !name.toLowerCase().endsWith(".apk")) throw new HttpError(400, "The app file must be an .apk");
    if (kind !== "apk" && !(IMAGE_TYPES[String(b.contentType)] || []).some((x) => name.toLowerCase().endsWith(x))) throw new HttpError(400, "Images must be PNG, JPG or WebP");
    await cleanupStale().catch(() => null);
    await budget(`up:${user.curieId}`, DAY, size, num("UPLOAD_MB_PER_USER_DAY", 1024) * MB, "You have reached today's upload limit. Try again tomorrow");
    await budget("up:all", DAY, size, num("UPLOAD_MB_ALL_DAY", 4096) * MB, "Uploads are very busy today. Try again later");
    const id = crypto.randomUUID(), key = `u/${user.curieId}/${id}/${kind}-${name}`;
    await run(`INSERT INTO uploads (id,curie_id,kind,key,filename,size,status,created_at) VALUES (?,?,?,?,?,?,?,?)`, id, user.curieId, kind, key, name, size, "pending", Date.now());
    return send({ id, uploadUrl: await signedUrl("PUT", key, 3600), maxBytes: limit }, 201);
  }
  const up = path.match(/^\/uploads\/([\w-]+)(\/complete)?$/);
  if (up) {
    const row = await one(`SELECT * FROM uploads WHERE id=? AND curie_id=?`, up[1], user.curieId);
    if (!row) throw new HttpError(404, "Upload not found");
    if (M === "GET" && !up[2]) return send({ id: row.id, kind: row.kind, status: row.status, size: Number(row.size) });
    if (M === "POST" && up[2]) {
      if (row.status !== "pending") return send({ ok: true });
      const key = String(row.key), size = await headObject(key);
      if (size === null) throw new HttpError(400, "The file did not finish uploading. Try again");
      if (size !== Number(row.size)) { await deleteObject(key); await run(`DELETE FROM uploads WHERE id=?`, row.id); throw new HttpError(400, "The uploaded file is not the size it should be. Upload it again"); }
      if (!magicOk(String(row.kind), await readStart(key))) {
        await deleteObject(key); await run(`DELETE FROM uploads WHERE id=?`, row.id);
        throw new HttpError(400, row.kind === "apk" ? "That is not an APK file" : "Images must be PNG, JPG or WebP");
      }
      await run(`UPDATE uploads SET status='done' WHERE id=?`, row.id);
      return send({ ok: true });
    }
  }

  // ----- submissions: a new app or a new version -----
  if (M === "POST" && path === "/submissions") {
    const b = await readJson(request);
    const kind = b.targetApp ? "version" : "new";
    if (kind === "version") { await ghCost(user, 2); await loadApp(user, String(b.targetApp)); }
    const apk = await doneUpload(user, b.apkUpload, "apk");
    const icon = b.iconUpload ? await doneUpload(user, b.iconUpload, "icon") : null;
    const shotIds = Array.isArray(b.shotUploads) ? b.shotUploads : [];
    if (shotIds.length > MAX_SHOTS) throw new HttpError(400, "At most 5 screenshots");
    for (const s of shotIds) await doneUpload(user, s, "shot");
    await ghCost(user, 3);
    const used = Number((await one(`SELECT COUNT(*) AS n FROM submissions WHERE curie_id=? AND status IN ('queued','checking','review','publishing')`, user.curieId)).n);
    if (used >= 3) throw new HttpError(429, "You already have 3 uploads being checked. Wait for them to finish");
    const category = CATEGORIES.includes(String(b.category)) ? String(b.category) : "tools";
    const id = crypto.randomUUID(), now = Date.now();
    await run(
      `INSERT INTO submissions (id,curie_id,username,display_name,kind,target_app,apk_upload,icon_upload,shot_uploads,name,category,description,notes,status,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, user.curieId, user.username, user.displayName, kind, kind === "version" ? String(b.targetApp) : "", apk.id, icon ? icon.id : "",
      JSON.stringify(shotIds), clean(b.name, 60), category, clean(b.description, 160), clean(b.notes, 500), "queued", now, now);
    const r = await dispatch("upload", id);
    if (!r || !r.ok) await run(`UPDATE submissions SET message=? WHERE id=?`, "Waiting for the checker to start", id);
    return send({ id, status: "queued" }, 201);
  }
  if (M === "GET" && path === "/submissions") {
    await sweepStuck().catch(() => null);
    const wantAll = url.searchParams.get("all") === "1" && user.admin;
    const rows = wantAll
      ? await all(`SELECT * FROM submissions ORDER BY created_at DESC LIMIT 100`)
      : await all(`SELECT * FROM submissions WHERE curie_id=? ORDER BY created_at DESC LIMIT 50`, user.curieId);
    return send({ submissions: rows.map((x) => subRow(x, user.admin)) });
  }
  const oneSub = path.match(/^\/submissions\/([\w-]+)$/);
  if (M === "GET" && oneSub) {
    const r = await one(`SELECT * FROM submissions WHERE id=? AND (curie_id=? OR ?=1)`, oneSub[1], user.curieId, user.admin ? 1 : 0);
    if (!r) throw new HttpError(404, "Not found");
    return send(subRow(r, user.admin));
  }
  const again = path.match(/^\/submissions\/([\w-]+)\/retry$/);
  if (M === "POST" && again) {
    const s = await one(`SELECT * FROM submissions WHERE id=? AND (curie_id=? OR ?=1)`, again[1], user.curieId, user.admin ? 1 : 0);
    if (!s) throw new HttpError(404, "Not found");
    if (!["queued", "checking", "publishing"].includes(String(s.status))) throw new HttpError(409, "This upload does not need to be started again");
    if (Date.now() - Number(s.updated_at) < 2 * 60_000) throw new HttpError(429, "Please wait a couple of minutes before trying again");
    await ghCost(user, 1);
    const r = await dispatch(s.status === "publishing" ? "publish" : "upload", String(s.id));
    await run(`UPDATE submissions SET tries = 0, updated_at = ?, message = ? WHERE id = ?`, Date.now(), r && r.ok ? "Trying again…" : "Waiting for GitHub to start the job", s.id);
    return send({ ok: !!(r && r.ok) });
  }
  const decide = path.match(/^\/submissions\/([\w-]+)\/(approve|reject)$/);
  if (M === "POST" && decide) {
    if (!user.admin) throw new HttpError(403, "Only the store owner can do this");
    const s = await one(`SELECT * FROM submissions WHERE id=?`, decide[1]);
    if (!s || s.status !== "review") throw new HttpError(409, "This upload is not waiting for approval");
    if (decide[2] === "approve") {
      const payload = JSON.parse(String(s.result_json)); validateResult(payload);
      try { checkRules((await readStore()).data, s, payload); } catch (err) { if (err instanceof HttpError) await failSubmission(s, err.message); throw err; }
      return send({ ok: true, status: await afterCheck(s, payload, false) });
    }
    await failSubmission(s, clean((await readJson(request)).reason, 200) || "The store owner did not approve this app");
    return send({ ok: true, status: "failed" });
  }

  // ----- my apps -----
  if (M === "GET" && path === "/apps") {
    const { data } = await readStore();
    const wantAll = url.searchParams.get("all") === "1" && user.admin;
    return send({ admin: user.admin, apps: data.apps.filter((a) => wantAll || a.owner === user.curieId).map((a) => appView(a, user)) });
  }
  const appM = path.match(APP_PATH);
  if (appM) {
    const id = appM[1], sub = appM[2] || "", arg = appM[3];
    if (!APP_ID_RE.test(id)) throw new HttpError(400, "Invalid app id");

    if (M === "PATCH" && !sub) {
      const b = await readJson(request);
      await ghCost(user, 3);
      await loadApp(user, id);
      await mutateStore(`Edit ${id}`, (data) => {
        const a = data.apps.find((x) => x.id === id);
        if (!a) throw new HttpError(404, "App not found");
        if (b.name !== undefined) { const n = clean(b.name, 60); if (!n) throw new HttpError(400, "The name cannot be empty"); a.name = n; }
        if (b.description !== undefined) a.description = clean(b.description, 160);
        if (b.category !== undefined) { if (!CATEGORIES.includes(String(b.category))) throw new HttpError(400, "Unknown category"); a.category = String(b.category); }
      });
      return send({ ok: true });
    }

    if (M === "POST" && sub === "media") {
      const b = await readJson(request);
      const kind = String(b.kind);
      if (!["icon", "shot"].includes(kind)) throw new HttpError(400, "Unknown file type");
      await ghCost(user, 8);
      const app = await loadApp(user, id);
      if (kind === "shot" && (app.screenshots || []).length >= MAX_SHOTS) throw new HttpError(400, "An app can have at most 5 screenshots. Remove one first");
      const upl = await doneUpload(user, b.upload, kind);
      const bytes = await getBytes(String(upl.key));
      const ext = imgExt(String(upl.filename));
      const name = `${kind}-${crypto.randomUUID().slice(0, 8)}.${ext}`;
      const rel = await ensureRelease(appTag(id), app.name, `Files for ${app.name}`);
      await uploadAsset(rel, name, bytes, mimeFor(ext));
      const link = relUrl(id, name);
      let replaced = "";
      try {
        await mutateStore(`Update ${kind} of ${id}`, (data) => {
          const a = data.apps.find((x) => x.id === id);
          if (!a) throw new HttpError(404, "App not found");
          if (kind === "icon") { replaced = a.icon || ""; a.icon = link; }
          else a.screenshots = [...(a.screenshots || []), link].slice(0, MAX_SHOTS);
        });
      } catch (err) { await deleteAssetByUrl(link); throw err; }
      await discardFiles([String(upl.id)]);
      await deleteAssetByUrl(replaced);
      return send({ ok: true, url: link });
    }

    if (M === "PUT" && sub === "screenshots") {
      const b = await readJson(request);
      await ghCost(user, 3);
      const app = await loadApp(user, id);
      const keep = Array.isArray(b.urls) ? b.urls.map(String) : [];
      const have = app.screenshots || [];
      if (!keep.every((u) => have.includes(u)) || new Set(keep).size !== keep.length) throw new HttpError(400, "Those screenshots do not belong to this app");
      await mutateStore(`Reorder screenshots of ${id}`, (data) => { const a = data.apps.find((x) => x.id === id); if (a) a.screenshots = keep; });
      for (const u of have.filter((x) => !keep.includes(x))) await deleteAssetByUrl(u);
      return send({ ok: true });
    }

    if (M === "DELETE" && sub === "versions" && arg) {
      const code = Number(arg);
      await ghCost(user, 3);
      const app = await loadApp(user, id);
      const vs = versionsOf(app);
      const target = vs.find((v) => v.versionCode === code);
      if (!target) throw new HttpError(404, "Version not found");
      if (vs.length === 1) throw new HttpError(400, "This is the only version. Delete the app instead");
      await mutateStore(`Remove ${id} version ${code}`, (data) => {
        const a = data.apps.find((x) => x.id === id);
        if (!a) throw new HttpError(404, "App not found");
        a.versions = versionsOf(a).filter((v) => v.versionCode !== code);
        a.latest = [...a.versions].sort((x, y) => y.versionCode - x.versionCode)[0];
        if (a.latest.debug) a.debug = true; else delete a.debug;
      });
      await deleteAssetByUrl(target.apkUrl);
      return send({ ok: true });
    }

    if (M === "DELETE" && !sub) {
      await ghCost(user, 3);
      await loadApp(user, id);
      await mutateStore(`Remove ${id}`, (data) => { data.apps = data.apps.filter((x) => x.id !== id); });
      await deleteAppRelease(id).catch(() => null); // all of this app's public files and its tag
      return send({ ok: true });
    }
  }

  throw new HttpError(404, "Not found");
}
