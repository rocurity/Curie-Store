# Rocurity Store (formerly Curie Store): move to Curie ID + Cloudflare

The whole store backend runs in one Cloudflare Worker, `rocurity-store-api`, with a D1 database.
Sign-in everywhere is Curie ID (OAuth + PKCE).

## Status

| Piece | Sign-in | Backend | State |
|---|---|---|---|
| Store website `store/` | Curie ID | Worker | Done |
| Android app `android/` | Curie ID (client `app_2t9eb4e5pm3tr57hdva7`) | Worker | Done, **not compiled yet** |
| Developer console `dev/` | Curie ID (client `app_48tnd4p643b7kseubm45`) | Worker | Done |
| Publish backend (uploads, checks, review, publishing) | n/a | Worker | Done |
| GitHub workflows `upload-check`, `upload-publish` | n/a | Worker, via the `STORE_API_URL` variable | Change one variable, no file edits |

Tested here: the Worker with 58 checks (`npm test`), and the console in headless Chromium (`test/console_signin.py`).
Not tested here: the real Backblaze, GitHub and Curie ID services, and the Android build.

## Files in this folder

    worker/
      src/index.js       router + store routes (ratings, reviews, wishlist, installs)
      src/publish.js     publish engine (uploads, submissions, review, apps, self-test, cron sweep)
      src/common.js      shared: errors, CORS, Curie ID token check
      schema.sql         D1 tables (store + publishing)
      wrangler.toml      settings and the 5-minute cron
      scripts/import.mjs old ratings/wishlists/installs -> SQL
      test/              run.mjs (store), publish.mjs (publishing, with fake B2 + GitHub), console_signin.py
    store/index.html     website
    dev/index.html       developer console
    android/...          Net.kt, Auth.kt, MainActivity.kt, AndroidManifest.xml, build.gradle.kts
    .github, tools, ...  rename only

Copy over the same paths in the repo.

## Cut-over, in order

Do this when no upload is in progress (an upload that started on the previous backend cannot finish on the Worker).

1. **Create the Worker and database**
   `cd worker && npm install && npx wrangler login`
   `npx wrangler d1 create rocurity-store`, then put the printed `database_id` in `wrangler.toml`
   `npx wrangler d1 execute rocurity-store --remote --file=schema.sql`
2. **Fill in `wrangler.toml`**: `B2_ENDPOINT`, `B2_REGION`, `B2_BUCKET` (same values as before), and `ADMINS`
   (your Curie ID; comma separated for more).
3. **Set the four secrets** (`npx wrangler secret put NAME`): `GITHUB_TOKEN`, `INTERNAL_SECRET`, `B2_KEY_ID`, `B2_APP_KEY`.
4. `npx wrangler deploy`. Check the printed URL against the one in the code (see below).
5. **Self-test** (checks Backblaze, GitHub, workflows, Curie ID):
   `curl -H "x-internal-secret: YOUR_SECRET" https://rocurity-store-api.rocurity.workers.dev/internal/selftest`
   Every check must say `"ok": true`. Fix what it names before going on.
6. **Optional, keep old ratings**: export from the previous backend in the format at the top of `scripts/import.mjs`, then
   `node scripts/import.mjs export.json > import.sql && npx wrangler d1 execute rocurity-store --remote --file=import.sql`
7. **Point GitHub at the Worker**: set the repository variable `STORE_API_URL` to the Worker URL
   (Settings, Secrets and variables, Actions, Variables), or `gh variable set STORE_API_URL --body https://...`.
8. **Register the console's redirect address** in Curie ID as exactly `https://rocurity.github.io/Curie-Store/dev/`.
   (The Android and website clients use `https://rocurity.github.io/Curie-Store/store/`.)
9. **Push** `store/` and `dev/` to the repo (GitHub Pages).
10. **Try it**: sign in to the console, upload a small test APK, watch it go Checking, Publishing, Live. Then delete the test app.
11. **Rebuild the APK** (`versionCode` 2).
12. Switch off the previous backend.

The Worker URL is assumed to be `https://rocurity-store-api.rocurity.workers.dev`. If `deploy` prints another one, change it in
`android/.../Net.kt` (`STORE_API`), `store/index.html` (`STORE_API`) and `dev/index.html` (`CFG.PUBLISH` and `CFG.STORE`).

## What changed in behaviour

| Before | Now (Worker) |
|---|---|
| Developer identity from Curie ID `/me` (`curieId` like `627507658c`) | `/oauth/userinfo` `sub`. **Assumed to be the same value**; app owners in `store.json` and `ADMINS` rely on it. |
| Console password login with device approval | Curie ID sign-in page (OAuth + PKCE); console and store share one session |
| Stuck uploads restarted only when someone opened the console | Also every 5 minutes by cron; old temporary files are cleaned up too |
| CORS limited to `ALLOWED_ORIGINS` | Any page may call (Bearer tokens only, no cookies); `ALLOWED_ORIGINS` is no longer used |
| Installs may have been counted per install | Counted once per person per app |
| Submission history in the previous database | Starts empty. Apps and owners live in `store.json`, so nothing public is lost |

Unchanged rules: 150/1/3 MB limits, 5 screenshots, 3 uploads in flight, per-user and global upload and GitHub-call budgets,
a new developer's first app waits for an admin, updates must increase the version code and keep the signing key,
temporary files are deleted after publishing.

## Android sign-in

1. App opens `curie-id.pages.dev/authorize.html` (client `app_2t9eb4e5pm3tr57hdva7`, PKCE, `state` starting `app-`).
2. Curie ID redirects to the store page (the registered redirect address).
3. The store page sees `app-` and forwards to `rocuritystore://auth?...` (with an "Open Rocurity Store" button as a fallback).
4. The app swaps the code for a token at `/oauth/token`.

People signed in with the old password login are signed out once.

## Rename: Curie Store to Rocurity Store

Renamed: visible names, the Worker (`rocurity-store-api`), the database (`rocurity-store`), the app link scheme
(`rocuritystore://`), bot and user-agent names, docs.

Kept on purpose:

| What | Why |
|---|---|
| Android `applicationId` `com.curie.store` | Changing it makes Android treat the app as a new one, so installed copies stop updating |
| "Curie ID" | Separate product; its pages say Curie ID |
| Curie Launcher, `.rcp`, `com.curie.hello`, `app.curie.notes` | Not the store itself |
| GitHub repo `Curie-Store` and the `/Curie-Store/` page address | A rename changes the address (below) |
| `curie-session` storage key | Other pages on `rocurity.github.io` may share it |

If you also rename the GitHub repo to `Rocurity-Store`, change all of these together or sign-in and publishing break until
they match: the redirect addresses of the three Curie ID clients, `STORE_BASE` (Net.kt), `STORE_JSON_URL`, `STORE_REPO` and
`STORE_SITE` (wrangler.toml), and the `releases/download/...` links in `store.json`.

## Security

The settings files in the zips you shared contain live keys (GitHub token, Backblaze key, internal secret). Only the
setting names were read. Since step 3 sets new secrets anyway, create fresh ones then and revoke the old ones: a new GitHub
token, a new Backblaze application key, and a new `INTERNAL_SECRET` (also update the `INTERNAL_SECRET` GitHub secret to
match). Revoke the old ones after step 10.
