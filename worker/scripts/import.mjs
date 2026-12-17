// Turn an export of earlier ratings, wishlists and installs into SQL for D1.
//
//   node scripts/import.mjs export.json > import.sql
//   npx wrangler d1 execute rocurity-store --remote --file=import.sql
//
// export.json:
// {
//   "ratings":  [{ "appId": "...", "curieId": "...", "name": "...", "stars": 5, "review": "...", "createdAt": 1700000000000, "updatedAt": 1700000000000 }],
//   "wishlist": [{ "curieId": "...", "appId": "...", "createdAt": 1700000000000 }],
//   "installs": [{ "appId": "...", "curieId": "...", "createdAt": 1700000000000 }]
// }
// createdAt / updatedAt are optional (milliseconds). Safe to run twice: rows are replaced, not duplicated.
import { readFileSync } from "node:fs";

const src = JSON.parse(readFileSync(process.argv[2] || "export.json", "utf8"));
const q = (v) => "'" + String(v ?? "").replace(/'/g, "''") + "'";
const ts = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.trunc(Number(v)) : Date.now());
const out = [];

for (const r of src.ratings || []) {
  const stars = Math.trunc(Number(r.stars));
  if (!(stars >= 1 && stars <= 5) || !r.appId || !r.curieId) continue;
  out.push(
    `INSERT OR REPLACE INTO ratings (app_id, curie_id, name, stars, review, created_at, updated_at) VALUES (${q(r.appId)}, ${q(r.curieId)}, ${q(r.name)}, ${stars}, ${q(String(r.review ?? "").slice(0, 500))}, ${ts(r.createdAt)}, ${ts(r.updatedAt ?? r.createdAt)});`
  );
}
for (const w of src.wishlist || []) {
  if (!w.appId || !w.curieId) continue;
  out.push(`INSERT OR REPLACE INTO wishlist (curie_id, app_id, created_at) VALUES (${q(w.curieId)}, ${q(w.appId)}, ${ts(w.createdAt)});`);
}
for (const i of src.installs || []) {
  if (!i.appId || !i.curieId) continue;
  out.push(`INSERT OR REPLACE INTO installs (app_id, curie_id, created_at) VALUES (${q(i.appId)}, ${q(i.curieId)}, ${ts(i.createdAt)});`);
}
console.log(out.join("\n"));
console.error(`${out.length} rows`);
