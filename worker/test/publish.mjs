// Publish pipeline end to end: upload -> check -> review -> publish -> live, plus the rules around it.
import assert from "node:assert/strict";
import { boot, runner, sha, CERT } from "./harness.mjs";

const { mf, db, call, w, b2Handle } = await boot();
const { t, done } = runner();
const CAROL = "tok-carol-0000", DAVE = "tok-dave-00000", ADMIN = "tok-admin-0000", ALICE = "tok-alice-0000";
const SECRET = { "x-internal-secret": "internal-secret-value" };

const APK = new Uint8Array(1000); APK.set([0x50, 0x4b, 0x03, 0x04]);
const PNG = new Uint8Array(500); PNG.set([0x89, 0x50, 0x4e, 0x47]);

/** Upload a file the way the console does: ask for a link, PUT the bytes, say it is complete. */
async function upload(token, kind, filename, bytes, contentType) {
  const r = await call("POST", "/uploads", { token, body: { kind, filename, size: bytes.length, contentType } });
  if (r.status !== 201) return r;
  const put = await b2Handle(new Request(r.data.uploadUrl, { method: "PUT", body: bytes }));
  assert.equal(put.status, 200);
  const c = await call("POST", `/uploads/${r.data.id}/complete`, { token });
  return { status: c.status, data: { ...c.data, id: r.data.id } };
}
const result = (appId, versionCode, over = {}) => ({
  appId, label: "App", version: { version: "1." + versionCode, versionCode, sha256: sha("b"), certSha256: sha("c"), sizeBytes: 1000, permissions: ["INTERNET"], ...over },
});
const sub = (id) => db.prepare("SELECT * FROM submissions WHERE id=?").bind(id).first();

// ---- configuration and access ----
await t("health check", async () => assert.equal((await call("GET", "/")).data.ok, true));
await t("publishing routes need sign-in", async () => {
  assert.equal((await call("GET", "/apps")).status, 401);
  assert.equal((await call("POST", "/uploads", { body: {} })).status, 401);
});
await t("internal routes refuse a wrong secret", async () => {
  assert.equal((await call("GET", "/internal/selftest")).status, 401);
  assert.equal((await call("GET", "/internal/selftest", { headers: { "x-internal-secret": "nope" } })).status, 401);
});
await t("self-test passes (internal and admin), is admin only", async () => {
  const a = await call("GET", "/internal/selftest", { headers: SECRET });
  assert.equal(a.data.ok, true, JSON.stringify(a.data.checks.filter((c) => !c.ok)));
  assert.equal((await call("GET", "/selftest", { token: ADMIN })).data.ok, true);
  assert.equal((await call("GET", "/selftest", { token: CAROL })).status, 403);
  assert.equal(w.b2.size, 0, "self-test must clean up after itself");
});

// ---- uploads ----
await t("upload validation", async () => {
  assert.equal((await call("POST", "/uploads", { token: CAROL, body: { kind: "exe", filename: "a.exe", size: 5 } })).status, 400);
  assert.equal((await call("POST", "/uploads", { token: CAROL, body: { kind: "apk", filename: "a.zip", size: 5 } })).status, 400);
  assert.equal((await call("POST", "/uploads", { token: CAROL, body: { kind: "apk", filename: "a.apk", size: 200 * 1024 * 1024 } })).status, 400);
  assert.equal((await call("POST", "/uploads", { token: CAROL, body: { kind: "icon", filename: "i.gif", size: 5, contentType: "image/gif" } })).status, 400);
});
await t("a file that is not an APK is refused and removed", async () => {
  const r = await upload(CAROL, "apk", "fake.apk", new Uint8Array(50).fill(7));
  assert.equal(r.status, 400); assert.match(r.data.error, /not an APK/);
  assert.equal(w.b2.size, 0);
});
await t("an upload of the wrong size is refused and removed", async () => {
  const r = await call("POST", "/uploads", { token: CAROL, body: { kind: "apk", filename: "a.apk", size: 999 } });
  await b2Handle(new Request(r.data.uploadUrl, { method: "PUT", body: APK }));
  const c = await call("POST", `/uploads/${r.data.id}/complete`, { token: CAROL });
  assert.equal(c.status, 400); assert.equal(w.b2.size, 0);
});
await t("completing an upload that never arrived fails", async () => {
  const r = await call("POST", "/uploads", { token: CAROL, body: { kind: "apk", filename: "a.apk", size: 1000 } });
  assert.equal((await call("POST", `/uploads/${r.data.id}/complete`, { token: CAROL })).status, 400);
  await db.prepare("DELETE FROM uploads").run();
});
await t("only the owner can see an upload", async () => {
  const r = await upload(CAROL, "apk", "mine.apk", APK);
  assert.equal(r.status, 200);
  assert.equal((await call("GET", `/uploads/${r.data.id}`, { token: DAVE })).status, 404);
  assert.equal((await call("GET", `/uploads/${r.data.id}`, { token: CAROL })).data.status, "done");
  await call("POST", "/submissions", { token: CAROL, body: { apkUpload: r.data.id, name: "tmp" } }); // use it so later cleanup is clean
  await db.prepare("DELETE FROM submissions").run(); w.dispatches.length = 0; w.b2.clear(); await db.prepare("DELETE FROM uploads").run();
});

// ---- a first app: check -> review -> publish -> live ----
let subId, apkUp, iconUp, shotUp;
await t("first app: submit with icon + screenshot", async () => {
  apkUp = (await upload(CAROL, "apk", "carol.apk", APK)).data.id;
  iconUp = (await upload(CAROL, "icon", "icon.png", PNG, "image/png")).data.id;
  shotUp = (await upload(CAROL, "shot", "s1.png", PNG, "image/png")).data.id;
  const r = await call("POST", "/submissions", { token: CAROL, body: { apkUpload: apkUp, iconUpload: iconUp, shotUploads: [shotUp], name: "Carol App", category: "games", description: "Fun", notes: "first" } });
  assert.equal(r.status, 201); subId = r.data.id;
  assert.deepEqual(w.dispatches.at(-1), { event_type: "upload", client_payload: { id: subId } });
});
await t("someone else's upload cannot be used", async () => {
  const mine = (await upload(DAVE, "apk", "d.apk", APK)).data.id;
  const r = await call("POST", "/submissions", { token: CAROL, body: { apkUpload: mine, name: "x" } });
  assert.equal(r.status, 400);
});
await t("checker: fetch the job and get a private download link", async () => {
  const j = await call("GET", `/internal/submissions/${subId}`, { headers: SECRET });
  assert.equal(j.data.kind, "new"); assert.equal(j.data.admin, false);
  assert.match(j.data.apk.downloadUrl, /X-Amz-Signature=/);
  assert.equal((await call("POST", `/internal/submissions/${subId}/status`, { headers: SECRET, body: { status: "checking", message: "Checking" } })).status, 200);
});
await t("checker: invalid result is refused", async () => {
  const bad = result("com.carol.app", 1, { certSha256: "nothex" });
  assert.equal((await call("POST", `/internal/submissions/${subId}/result`, { headers: SECRET, body: bad })).status, 400);
});
await t("checker: good result sends a first-time developer to review", async () => {
  const r = await call("POST", `/internal/submissions/${subId}/result`, { headers: SECRET, body: result("com.carol.app", 1) });
  assert.equal(r.data.status, "review");
  assert.equal((await call("GET", `/submissions/${subId}`, { token: CAROL })).data.review, undefined, "review details are for admins");
  const adminView = await call("GET", "/submissions?all=1", { token: ADMIN });
  const row = adminView.data.submissions.find((s) => s.id === subId);
  assert.equal(row.status, "review"); assert.equal(row.review.versionCode, 1); assert.equal(row.owner, "carol-id");
  assert.equal((await call("GET", "/submissions?all=1", { token: CAROL })).data.submissions.every((s) => s.id === subId), true, "?all=1 is ignored for non-admins");
});
await t("only an admin approves", async () => {
  assert.equal((await call("POST", `/submissions/${subId}/approve`, { token: CAROL })).status, 403);
  const r = await call("POST", `/submissions/${subId}/approve`, { token: ADMIN });
  assert.equal(r.data.status, "publishing");
  assert.equal(w.dispatches.at(-1).event_type, "publish");
});
await t("publisher: file plan has fixed names and private links", async () => {
  const p = await call("GET", `/internal/submissions/${subId}/publish`, { headers: SECRET });
  assert.equal(p.data.tag, "app-com.carol.app");
  const names = p.data.files.map((f) => f.role + ":" + f.name);
  const tag8 = subId.slice(0, 8);
  assert.deepEqual(names, ["apk:com.carol.app-1.apk", `icon:icon-${tag8}.png`, `shot:shot-${tag8}-1.png`]);
  assert.ok(p.data.files.every((f) => /X-Amz-Signature=/.test(f.downloadUrl)));
});
await t("publisher: a different file hash is refused and the app is not listed", async () => {
  // use a second, throwaway submission for the failure path
  const a = (await upload(DAVE, "apk", "d.apk", APK)).data.id;
  const s2 = (await call("POST", "/submissions", { token: DAVE, body: { apkUpload: a, name: "Dave" } })).data.id;
  await call("POST", `/internal/submissions/${s2}/result`, { headers: SECRET, body: result("com.dave.app", 1) });
  await call("POST", `/submissions/${s2}/approve`, { token: ADMIN });
  const r = await call("POST", `/internal/submissions/${s2}/published`, { headers: SECRET, body: { sha256: sha("9") } });
  assert.equal(r.status, 409);
  assert.equal((await sub(s2)).status, "failed");
  assert.equal(w.store.apps.some((x) => x.id === "com.dave.app"), false);
});
await t("publisher: success lists the app and cleans the temporary files", async () => {
  const r = await call("POST", `/internal/submissions/${subId}/published`, { headers: SECRET, body: { sha256: sha("b") } });
  assert.equal(r.data.status, "live");
  const app = w.store.apps.find((x) => x.id === "com.carol.app");
  assert.equal(app.owner, "carol-id"); assert.equal(app.name, "Carol App"); assert.equal(app.category, "games");
  assert.equal(app.latest.versionCode, 1); assert.equal(app.author, "carol");
  assert.equal(app.latest.apkUrl, "https://github.com/rocurity/Curie-Store/releases/download/app-com.carol.app/com.carol.app-1.apk");
  assert.equal(app.screenshots.length, 1); assert.match(app.icon, /icon-/);
  assert.equal((await sub(subId)).status, "live");
  assert.equal([...w.b2.keys()].some((k) => k.includes("carol.apk") || k.includes("icon.png")), false, "temporary files deleted");
});

// ---- new versions ----
async function newVersion(token, appId, versionCode, over = {}) {
  const a = (await upload(token, "apk", "v.apk", APK)).data.id;
  const r = await call("POST", "/submissions", { token, body: { apkUpload: a, targetApp: appId, notes: "n" } });
  if (r.status !== 201) return { r };
  const chk = await call("POST", `/internal/submissions/${r.data.id}/result`, { headers: SECRET, body: result(appId, versionCode, over) });
  return { r, chk, id: r.data.id };
}
await t("version update by the owner skips review and goes straight to publishing", async () => {
  const v = await newVersion(CAROL, "com.carol.app", 2, { certSha256: sha("c") });
  assert.equal(v.chk.data.status, "publishing");
  await call("POST", `/internal/submissions/${v.id}/published`, { headers: SECRET, body: { sha256: sha("b") } });
  const app = w.store.apps.find((x) => x.id === "com.carol.app");
  assert.equal(app.latest.versionCode, 2); assert.deepEqual(app.versions.map((x) => x.versionCode), [2, 1]);
});
await t("version code must go up", async () => {
  const v = await newVersion(CAROL, "com.carol.app", 2);
  assert.equal(v.chk.status, 409); assert.match(v.chk.data.error, /must increase/);
  assert.equal((await sub(v.id)).status, "failed");
});
await t("signing key must not change", async () => {
  const v = await newVersion(CAROL, "com.carol.app", 3, { certSha256: sha("d") });
  assert.equal(v.chk.status, 409); assert.match(v.chk.data.error, /signing key/);
});
await t("nobody else can update someone's app", async () => {
  assert.equal((await newVersion(DAVE, "com.carol.app", 5)).r.status, 403);
});
await t("a new upload cannot claim an existing app id", async () => {
  const a = (await upload(DAVE, "apk", "x.apk", APK)).data.id;
  const s = (await call("POST", "/submissions", { token: DAVE, body: { apkUpload: a, name: "steal" } })).data.id;
  const chk = await call("POST", `/internal/submissions/${s}/result`, { headers: SECRET, body: result("com.carol.app", 9) });
  assert.equal(chk.status, 403);
});

// ---- my apps ----
await t("my apps / all apps / permissions", async () => {
  const mine = await call("GET", "/apps", { token: CAROL });
  assert.deepEqual(mine.data.apps.map((a) => a.id), ["com.carol.app"]);
  assert.equal(mine.data.apps[0].canEdit, true); assert.equal(mine.data.admin, false);
  assert.match(mine.data.apps[0].iconUrl, /^https:\/\//);
  const all = await call("GET", "/apps?all=1", { token: ADMIN });
  assert.equal(all.data.apps.length, 3); assert.equal(all.data.admin, true);
  assert.equal((await call("GET", "/apps?all=1", { token: CAROL })).data.apps.length, 1);
  assert.equal((await call("PATCH", "/apps/com.carol.app", { token: DAVE, body: { name: "x" } })).status, 403);
});
await t("edit name, description, category", async () => {
  assert.equal((await call("PATCH", "/apps/com.carol.app", { token: CAROL, body: { name: "  " } })).status, 400);
  assert.equal((await call("PATCH", "/apps/com.carol.app", { token: CAROL, body: { category: "nope" } })).status, 400);
  assert.equal((await call("PATCH", "/apps/com.carol.app", { token: CAROL, body: { name: "Carol Pro", description: "Better", category: "tools" } })).status, 200);
  const a = w.store.apps.find((x) => x.id === "com.carol.app");
  assert.deepEqual([a.name, a.description, a.category], ["Carol Pro", "Better", "tools"]);
});
await t("an admin can edit a legacy app that has no owner; a developer cannot", async () => {
  assert.equal((await call("PATCH", "/apps/com.curie.hello", { token: CAROL, body: { name: "x" } })).status, 403);
  assert.equal((await call("PATCH", "/apps/com.curie.hello", { token: ADMIN, body: { name: "Hello!" } })).status, 200);
});
await t("a save that collides with another one is retried and still lands", async () => {
  w.conflictOnce = 2; const before = w.storeSha;
  assert.equal((await call("PATCH", "/apps/com.carol.app", { token: CAROL, body: { description: "After collisions" } })).status, 200);
  assert.equal(w.conflictOnce, 0);
  assert.equal(w.store.apps.find((x) => x.id === "com.carol.app").description, "After collisions");
  assert.ok(w.storeSha >= before + 3);
});
await t("if GitHub keeps failing, the edit fails cleanly and nothing changes", async () => {
  w.failStorePut = 1;
  assert.equal((await call("PATCH", "/apps/com.carol.app", { token: CAROL, body: { description: "Should not stick" } })).status, 502);
  assert.equal(w.store.apps.find((x) => x.id === "com.carol.app").description, "After collisions");
});
await t("add an icon and a screenshot to a live app", async () => {
  const ic = (await upload(CAROL, "icon", "new.png", PNG, "image/png")).data.id;
  const r = await call("POST", "/apps/com.carol.app/media", { token: CAROL, body: { kind: "icon", upload: ic } });
  assert.equal(r.status, 200); assert.match(r.data.url, /\/app-com\.carol\.app\/icon-/);
  assert.equal(w.store.apps.find((x) => x.id === "com.carol.app").icon, r.data.url);
  const sh = (await upload(CAROL, "shot", "s2.png", PNG, "image/png")).data.id;
  const r2 = await call("POST", "/apps/com.carol.app/media", { token: CAROL, body: { kind: "shot", upload: sh } });
  const a = w.store.apps.find((x) => x.id === "com.carol.app");
  assert.equal(a.screenshots.length, 2); assert.equal(a.screenshots[1], r2.data.url);
  assert.equal([...w.b2.keys()].some((k) => k.includes("new.png")), false);
});
await t("reorder / remove screenshots", async () => {
  const a = w.store.apps.find((x) => x.id === "com.carol.app");
  const [one, two] = a.screenshots;
  assert.equal((await call("PUT", "/apps/com.carol.app/screenshots", { token: CAROL, body: { urls: ["https://evil/x.png"] } })).status, 400);
  assert.equal((await call("PUT", "/apps/com.carol.app/screenshots", { token: CAROL, body: { urls: [two, one] } })).status, 200);
  assert.deepEqual(w.store.apps.find((x) => x.id === "com.carol.app").screenshots, [two, one]);
  assert.equal((await call("PUT", "/apps/com.carol.app/screenshots", { token: CAROL, body: { urls: [two] } })).status, 200);
});
await t("delete one version; the last version cannot be deleted", async () => {
  assert.equal((await call("DELETE", "/apps/com.carol.app/versions/2", { token: CAROL })).status, 200);
  const a = w.store.apps.find((x) => x.id === "com.carol.app");
  assert.equal(a.latest.versionCode, 1); assert.equal(a.versions.length, 1);
  assert.equal((await call("DELETE", "/apps/com.carol.app/versions/1", { token: CAROL })).status, 400);
  assert.equal((await call("DELETE", "/apps/com.carol.app/versions/77", { token: CAROL })).status, 404);
});
await t("delete an app removes it and its public release", async () => {
  assert.equal(w.releases.has("app-com.carol.app"), true);
  assert.equal((await call("DELETE", "/apps/com.carol.app", { token: DAVE })).status, 403);
  assert.equal((await call("DELETE", "/apps/com.carol.app", { token: CAROL })).status, 200);
  assert.equal(w.store.apps.some((x) => x.id === "com.carol.app"), false);
  assert.equal(w.releases.has("app-com.carol.app"), false);
});

// ---- limits, retries, housekeeping ----
await t("at most 3 uploads in flight per person", async () => {
  await db.prepare("DELETE FROM submissions").run();
  for (let i = 0; i < 3; i++) {
    const a = (await upload(DAVE, "apk", `a${i}.apk`, APK)).data.id;
    assert.equal((await call("POST", "/submissions", { token: DAVE, body: { apkUpload: a, name: "n" + i } })).status, 201);
  }
  const a = (await upload(DAVE, "apk", "a4.apk", APK)).data.id;
  assert.equal((await call("POST", "/submissions", { token: DAVE, body: { apkUpload: a, name: "n4" } })).status, 429);
});
await t("retry waits two minutes, then restarts the job", async () => {
  const s = await db.prepare("SELECT id FROM submissions WHERE curie_id='dave-id' LIMIT 1").first();
  assert.equal((await call("POST", `/submissions/${s.id}/retry`, { token: DAVE })).status, 429);
  await db.prepare("UPDATE submissions SET updated_at=? WHERE id=?").bind(Date.now() - 3 * 60_000, s.id).run();
  const n = w.dispatches.length;
  assert.equal((await call("POST", `/submissions/${s.id}/retry`, { token: DAVE })).data.ok, true);
  assert.equal(w.dispatches.length, n + 1);
  assert.equal((await call("POST", `/submissions/${s.id}/retry`, { token: ALICE })).status, 404, "not someone else's");
});
await t("cron: stuck jobs are restarted twice, then failed with a clear message", async () => {
  const worker = await mf.getWorker();
  const s = await db.prepare("SELECT id FROM submissions WHERE curie_id='dave-id' LIMIT 1").first();
  const stale = () => db.prepare("UPDATE submissions SET updated_at=? WHERE id=?").bind(Date.now() - 20 * 60_000, s.id).run();
  await db.prepare("UPDATE submissions SET tries=0 WHERE id=?").bind(s.id).run();
  for (let i = 1; i <= 2; i++) {
    await stale(); const n = w.dispatches.length;
    await worker.scheduled({ cron: "*/5 * * * *" });
    assert.equal(w.dispatches.length > n, true); assert.equal((await sub(s.id)).tries, i);
  }
  await stale();
  await worker.scheduled({ cron: "*/5 * * * *" });
  const row = await sub(s.id);
  assert.equal(row.status, "failed"); assert.match(row.message, /did not finish/);
});
await t("cron: unused temporary files older than a day are deleted", async () => {
  const worker = await mf.getWorker();
  const f = (await upload(ALICE, "icon", "old.png", PNG, "image/png")).data.id;
  assert.equal([...w.b2.keys()].some((k) => k.includes("old.png")), true);
  await db.prepare("UPDATE uploads SET created_at=? WHERE id=?").bind(Date.now() - 2 * 86_400_000, f).run();
  await worker.scheduled({ cron: "*/5 * * * *" });
  assert.equal([...w.b2.keys()].some((k) => k.includes("old.png")), false);
});
await t("review can be switched off: a first app publishes at once", async () => {
  const off = await boot({ REVIEW_NEW_DEVELOPERS: "false" });
  const up = async (kind, file, bytes, ct) => {
    const r = await off.call("POST", "/uploads", { token: "tok-bob-000000", body: { kind, filename: file, size: bytes.length, contentType: ct } });
    await off.b2Handle(new Request(r.data.uploadUrl, { method: "PUT", body: bytes }));
    await off.call("POST", `/uploads/${r.data.id}/complete`, { token: "tok-bob-000000" });
    return r.data.id;
  };
  const id = (await off.call("POST", "/submissions", { token: "tok-bob-000000", body: { apkUpload: await up("apk", "b.apk", APK), name: "Bob" } })).data.id;
  const r = await off.call("POST", `/internal/submissions/${id}/result`, { headers: SECRET, body: result("com.bob.app", 1) });
  assert.equal(r.data.status, "publishing");
  await off.mf.dispose();
});
await t("an admin's own first app skips review", async () => {
  const r = await call("POST", "/uploads", { token: ADMIN, body: { kind: "apk", filename: "z.apk", size: APK.length } });
  await b2Handle(new Request(r.data.uploadUrl, { method: "PUT", body: APK }));
  await call("POST", `/uploads/${r.data.id}/complete`, { token: ADMIN });
  const id = (await call("POST", "/submissions", { token: ADMIN, body: { apkUpload: r.data.id, name: "Admin app" } })).data.id;
  assert.equal((await call("POST", `/internal/submissions/${id}/result`, { headers: SECRET, body: result("com.admin.app", 1) })).data.status, "publishing");
  // GitHub refuses to save the app list at the last step: the job fails with a reason and nothing is listed
  w.failStorePut = 1;
  const pub = await call("POST", `/internal/submissions/${id}/published`, { headers: SECRET, body: { sha256: sha("b") } });
  assert.equal(pub.status, 502);
  const row = await sub(id);
  assert.equal(row.status, "failed"); assert.match(row.message, /Could not save/);
  assert.equal(w.store.apps.some((x) => x.id === "com.admin.app"), false);
});

done();
await mf.dispose();
