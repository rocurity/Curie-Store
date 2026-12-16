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
