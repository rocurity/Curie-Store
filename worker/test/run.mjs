// Store API checks (ratings, reviews, wishlist, installs) against fake Curie ID, B2 and GitHub. No network needed.
import assert from "node:assert/strict";
import { boot, runner } from "./harness.mjs";

const { mf, call } = await boot();
const { t, done } = runner();

const A = "tok-alice-0000", B = "tok-bob-000000", NOTES = "app.curie.notes";

await t("CORS preflight", async () => {
  const r = await mf.dispatchFetch("https://api.test/stats", { method: "OPTIONS" });
  assert.equal(r.status, 204);
  assert.equal(r.headers.get("access-control-allow-origin"), "*");
});
await t("empty stats", async () => assert.deepEqual((await call("GET", "/stats")).data, { apps: {} }));
await t("anonymous app detail has no mine/wishlisted", async () => {
  const { status, data } = await call("GET", `/apps/${NOTES}`);
  assert.equal(status, 200);
  assert.deepEqual(data, { rating: 0, ratings: 0, installs: 0 });
});
await t("rating needs sign-in", async () => assert.equal((await call("PUT", `/apps/${NOTES}/rating`, { body: { stars: 5 } })).status, 401));
await t("bad token is 401", async () => assert.equal((await call("PUT", `/apps/${NOTES}/rating`, { token: "nope-nope-nope", body: { stars: 5 } })).status, 401));
await t("validates stars", async () => {
  for (const stars of [0, 6, 2.5, "x", null]) assert.equal((await call("PUT", `/apps/${NOTES}/rating`, { token: A, body: { stars } })).status, 400);
});
await t("unknown app refused", async () => assert.equal((await call("PUT", "/apps/not.in.store/rating", { token: A, body: { stars: 4 } })).status, 404));
await t("bad app id refused", async () => assert.equal((await call("GET", "/apps/bad%20id")).status, 400));
await t("alice rates 5 with review, bob rates 3", async () => {
  assert.equal((await call("PUT", `/apps/${NOTES}/rating`, { token: A, body: { stars: 5, review: "  Lovely notepad  " } })).status, 200);
  assert.equal((await call("PUT", `/apps/${NOTES}/rating`, { token: B, body: { stars: 3 } })).status, 200);
});
await t("average and count", async () => {
  const { data } = await call("GET", `/apps/${NOTES}`);
  assert.equal(data.rating, 4); assert.equal(data.ratings, 2);
});
await t("re-rating updates, does not duplicate", async () => {
  await call("PUT", `/apps/${NOTES}/rating`, { token: B, body: { stars: 4, review: "Better now" } });
  const { data } = await call("GET", `/apps/${NOTES}`);
  assert.equal(data.ratings, 2); assert.equal(data.rating, 4.5);
});
await t("signed-in detail shows mine + wishlisted", async () => {
  const { data } = await call("GET", `/apps/${NOTES}`, { token: A });
  assert.deepEqual(data.mine, { stars: 5, review: "Lovely notepad" });
  assert.equal(data.wishlisted, false);
});
await t("signed-in with no rating gets mine: null", async () => {
  const { data } = await call("GET", "/apps/com.curie.hello", { token: A });
  assert.equal(data.mine, null);
});
await t("reviews list, newest first, with names", async () => {
  const { data } = await call("GET", `/apps/${NOTES}/reviews?limit=5`);
  assert.deepEqual(data.reviews.map((r) => [r.name, r.stars, r.review]), [["Bob", 4, "Better now"], ["Alice", 5, "Lovely notepad"]]);
});
await t("review length is capped at 500", async () => {
  await call("PUT", `/apps/${NOTES}/rating`, { token: A, body: { stars: 5, review: "x".repeat(900) } });
  assert.equal((await call("GET", `/apps/${NOTES}`, { token: A })).data.mine.review.length, 500);
});
await t("wishlist add / list / remove, per person", async () => {
  assert.equal((await call("GET", "/me/wishlist")).status, 401);
  await call("PUT", `/me/wishlist/${NOTES}`, { token: A });
  await call("PUT", `/me/wishlist/${NOTES}`, { token: A }); // idempotent
  assert.deepEqual((await call("GET", "/me/wishlist", { token: A })).data, { apps: [NOTES] });
  assert.deepEqual((await call("GET", "/me/wishlist", { token: B })).data, { apps: [] });
  assert.equal((await call("GET", `/apps/${NOTES}`, { token: A })).data.wishlisted, true);
  await call("DELETE", `/me/wishlist/${NOTES}`, { token: A });
  assert.deepEqual((await call("GET", "/me/wishlist", { token: A })).data, { apps: [] });
});
await t("installs count once per person", async () => {
  assert.equal((await call("POST", `/apps/${NOTES}/install`)).status, 401);
  await call("POST", `/apps/${NOTES}/install`, { token: A });
  await call("POST", `/apps/${NOTES}/install`, { token: A });
  await call("POST", `/apps/${NOTES}/install`, { token: B });
  assert.equal((await call("GET", `/apps/${NOTES}`)).data.installs, 2);
});
await t("stats across apps", async () => {
  const { data } = await call("GET", "/stats");
  assert.deepEqual(data.apps[NOTES], { rating: 4.5, ratings: 2, installs: 2 });
});
await t("delete rating", async () => {
  await call("DELETE", `/apps/${NOTES}/rating`, { token: A });
  const { data } = await call("GET", `/apps/${NOTES}`, { token: A });
  assert.equal(data.ratings, 1); assert.equal(data.mine, null);
});
await t("unknown route is 404 JSON", async () => assert.equal((await call("GET", "/nope")).data.error, "Not found"));

done();
await mf.dispose();
