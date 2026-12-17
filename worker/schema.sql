-- Rocurity Store: ratings, reviews, wishlist, installs. One row per (app, person).
CREATE TABLE IF NOT EXISTS ratings (
  app_id     TEXT    NOT NULL,
  curie_id   TEXT    NOT NULL,
  name       TEXT    NOT NULL DEFAULT '',
  stars      INTEGER NOT NULL CHECK (stars BETWEEN 1 AND 5),
  review     TEXT    NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (app_id, curie_id)
);
CREATE INDEX IF NOT EXISTS ratings_recent ON ratings (app_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS wishlist (
  curie_id   TEXT    NOT NULL,
  app_id     TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (curie_id, app_id)
);

-- Installs are counted once per person per app, so reinstalling does not inflate the number.
CREATE TABLE IF NOT EXISTS installs (
  app_id     TEXT    NOT NULL,
  curie_id   TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (app_id, curie_id)
);

-- ===== Publishing =====
CREATE TABLE IF NOT EXISTS uploads (
  id TEXT PRIMARY KEY, curie_id TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,
  filename TEXT NOT NULL, size INTEGER NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS submissions (
  id TEXT PRIMARY KEY, curie_id TEXT NOT NULL, username TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL, target_app TEXT NOT NULL DEFAULT '', apk_upload TEXT NOT NULL,
  icon_upload TEXT NOT NULL DEFAULT '', shot_uploads TEXT NOT NULL DEFAULT '[]', name TEXT NOT NULL DEFAULT '', category TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, message TEXT NOT NULL DEFAULT '',
  app_id TEXT NOT NULL DEFAULT '', result_json TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS sub_user ON submissions (curie_id, created_at);

CREATE TABLE IF NOT EXISTS budgets (
  key TEXT NOT NULL, bucket INTEGER NOT NULL, n INTEGER NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY (key, bucket)
);
