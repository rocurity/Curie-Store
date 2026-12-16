# Rocurity Store (formerly Curie Store): Curie ID + Cloudflare migration

## Status

| Piece | Sign-in | Backend | State |
|---|---|---|---|
| Store website (`store/index.html`) | Curie ID OAuth (already was) | **Cloudflare Worker** `rocurity-store-api` | Done |
| Android app | **Curie ID OAuth + PKCE** (was password login on Val Town) | **Cloudflare Worker** | Done, not compiled (see below) |
| Developer portal (`dev/index.html`) | Still legacy Val Town login | Stats on Worker; **uploads/submissions still Val Town** | Blocked on the publish val source |
| GitHub workflows (`upload-check`, `upload-publish`) | n/a | Still call Val Town via `STORE_API_URL` | Blocked on the publish val source |

## What is in this folder

    worker/            Cloudflare Worker + D1 (ratings, reviews, wishlist, installs)
      src/index.js       the API (same routes and JSON as the Val Town store val)
      schema.sql         D1 tables
      test/run.mjs       20 checks, run with: npm install && npm test
      scripts/import.mjs turns an export of the old data into SQL for D1
    store/index.html   STORE_API -> Worker; hands Android sign-ins back to the app
    dev/index.html     stats URL -> Worker (rest unchanged for now)
    android/...        Net.kt, Auth.kt, MainActivity.kt, AndroidManifest.xml, build.gradle.kts

Copy these over the same paths in the repo.

## Deploy

1. `cd worker && npm install && npx wrangler login`
2. `npm run db:create`, paste the printed `database_id` into `wrangler.toml`
3. `npm run db:init`
4. `npx wrangler deploy`. It prints the Worker URL.
   The code assumes `https://rocurity-store-api.rocurity.workers.dev` (same account subdomain as Curie ID).
   If yours differs, change it in three places: `android/.../Net.kt` (`STORE_API`), `store/index.html` (`STORE_API`), `dev/index.html` (`CFG.STORE`).
5. Optional, keeps old ratings: export the old data from Val Town in the format at the top of `scripts/import.mjs`, then
   `node scripts/import.mjs export.json > import.sql && npx wrangler d1 execute rocurity-store --remote --file=import.sql`
6. Commit and push `store/` and `dev/` (GitHub Pages), then rebuild the APK (`versionCode` is now 2).

## How Android sign-in works now

1. App opens `curie-id.pages.dev/authorize.html` in the browser (client `app_2t9eb4e5pm3tr57hdva7` (Rocurity Store Android), PKCE, state starts with `app-`).
2. Curie ID redirects to the store page, as it already does for the website.
3. The store page sees `app-` in `state` and forwards the result to `rocuritystore://auth?...` (with an "Open Rocurity Store" button as a fallback).
4. The app swaps the code for a token at `/oauth/token` and reads `/oauth/userinfo`.

The Android client is registered in Curie ID with the store page as its redirect address, so the code can only come back through that page.
Anyone signed in with the old password login is signed out once and signs in again.

## Assumptions to check

- Curie ID's `/oauth/userinfo` returns `sub`, `name`, `preferred_username` (the website already relies on these).
- A person's `sub` equals their old `curieId`. If not, imported ratings and wishlists will not match anyone. Map the ids in the export.
- Installs are now counted once per person per app. The Val Town version may have counted every install.
- The Worker refuses ratings and wishlist entries for apps not in `store.json` (fails open if the file cannot be fetched).
- The Android app was not compiled here (no Kotlin/Android SDK in this environment). `Auth.kt` was checked by hand against `Ui.kt`.

## What I still need for the rest

The Val Town source for the publish val is not in the zip. It holds the upload, submission, approval, retry,
`/internal/...` and `/selftest` logic, and it signs Backblaze upload links and starts the GitHub workflows.
Send that source (and the Curie ID legacy val if the dev login still depends on it) and the same Worker gets
those routes, the dev portal moves to Curie ID OAuth, and `STORE_API_URL` in the workflows points at Cloudflare.
The dev portal login has to move together with the publish backend: the Val Town publish val checks the
old tokens, so switching the portal's login alone would break uploads.

## Rename: Curie Store -> Rocurity Store

Renamed: every visible name (website, developer console, Android app label and screens), the Worker (`rocurity-store-api`),
the D1 database (`rocurity-store`), the sign-in return link (`rocuritystore://auth`), bot/user-agent names, docs and comments.

Kept on purpose:

| What | Why |
|---|---|
| Android `applicationId` / package `com.curie.store` | Changing it makes Android treat the app as a new one: installed copies stop updating, and the signed `com.curie.store` entry in `store.json` and its release tag would have to change too. |
| "Curie ID" (name of the sign-in system) | It is a separate product and its sign-in pages say "Curie ID". |
| "Curie Launcher", `.rcp` packages, `com.curie.hello`, `app.curie.notes` | They are the launcher/runtime and the apps in the store, not the store itself. |
| GitHub repo name and Pages path `/Curie-Store/` | Renaming the repo changes the address (see below). |
| `curie-session` browser storage key | Other pages on `rocurity.github.io` may share it; renaming would sign people out of those. |

### If you also rename the GitHub repo to `Rocurity-Store`

The Pages address becomes `https://rocurity.github.io/Rocurity-Store/`. Then:
1. In Curie ID, change the redirect address of **both** the website client and the Android client (`app_2t9eb4e5pm3tr57hdva7`) to `https://rocurity.github.io/Rocurity-Store/store/`.
2. Change `STORE_BASE` in `Net.kt` and `STORE_JSON_URL` in `worker/wrangler.toml` to the new address.
3. Every `releases/download/...Curie-Store...` link in `store/store.json` needs the new repo name (GitHub redirects old release links, but do not rely on that).
Do these in one go, or sign-in breaks until they match.

## Curie ID clients

| Client | ID | Redirect address |
|---|---|---|
| Website | `curie-store` (existing) | `https://rocurity.github.io/Curie-Store/store/` |
| Android app | `app_2t9eb4e5pm3tr57hdva7` | `https://rocurity.github.io/Curie-Store/store/` |
| Developer console | `app_48tnd4p643b7kseubm45` | `https://rocurity.github.io/Curie-Store/dev/` (must be registered as exactly this) |

The console client is ready, but the console cannot use it until the publish backend moves (see above).
