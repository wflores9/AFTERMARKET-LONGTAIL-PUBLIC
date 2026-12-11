// Canonical Long Tail schema: one definition for node:sqlite and Cloudflare D1.
export default `-- AFTERMARKET Long Tail persistent intelligence schema (SQLite / Cloudflare D1).
-- One schema for local node:sqlite and D1. Observations keep both the
-- provider observation time and our knowledge (receipt) time.
CREATE TABLE IF NOT EXISTS lt_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);

-- Provider receipts form a hash chain: chain = sha256(prev_chain || sha256).
CREATE TABLE IF NOT EXISTS lt_receipts(
  id TEXT PRIMARY KEY,seq INTEGER NOT NULL UNIQUE,provider TEXT NOT NULL,origin TEXT NOT NULL,resource TEXT NOT NULL,
  requested_at TEXT NOT NULL,received_at TEXT NOT NULL,status INTEGER NOT NULL,bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,prev_chain TEXT NOT NULL,chain TEXT NOT NULL,run_id TEXT,
  payload_state TEXT NOT NULL CHECK(payload_state IN('sealed','not-retained','expired')),
  payload_iv TEXT,payload_ct TEXT,payload_expires_at TEXT);
CREATE INDEX IF NOT EXISTS lt_receipts_resource ON lt_receipts(resource,received_at);
CREATE INDEX IF NOT EXISTS lt_receipts_received ON lt_receipts(received_at);
-- Authenticated chain anchors. A row states that the retained receipt at seq
-- continues from prev_chain and that receipts from_seq..seq-1 were removed by
-- retention (from_seq NULL: history before seq predates the checkpoint). The
-- mac is keyed outside the database. An anchor is deleted with its receipt, so
-- no hash derived from an expired receipt outlives the receipt that carries it.
CREATE TABLE IF NOT EXISTS lt_chain_anchors(seq INTEGER PRIMARY KEY,from_seq INTEGER,prev_chain TEXT NOT NULL,mac TEXT NOT NULL,created_at TEXT NOT NULL);
-- Write guard: a batch inserts a row only when the checkpoint is unchanged
-- since it was read, so a concurrent writer aborts the whole batch.
CREATE TABLE IF NOT EXISTS lt_guard(ok INTEGER NOT NULL CHECK(ok=1));

CREATE TABLE IF NOT EXISTS lt_runs(
  id TEXT PRIMARY KEY,kind TEXT NOT NULL,origin TEXT NOT NULL,started_at TEXT NOT NULL,finished_at TEXT,
  status TEXT NOT NULL,requests INTEGER NOT NULL DEFAULT 0,rows INTEGER NOT NULL DEFAULT 0,duplicates INTEGER NOT NULL DEFAULT 0,
  conflicts INTEGER NOT NULL DEFAULT 0,error TEXT);

CREATE TABLE IF NOT EXISTS lt_pools(
  network TEXT NOT NULL,address TEXT NOT NULL,name TEXT,dex TEXT,base_token TEXT,created_at TEXT,
  first_seen_at TEXT NOT NULL,first_seen_source TEXT NOT NULL,last_seen_at TEXT NOT NULL,
  tracked INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(network,address));
CREATE INDEX IF NOT EXISTS lt_pools_tracked ON lt_pools(network,tracked,first_seen_at);

CREATE TABLE IF NOT EXISTS lt_pool_obs(
  network TEXT NOT NULL,address TEXT NOT NULL,observed_at TEXT NOT NULL,known_at TEXT NOT NULL,source TEXT NOT NULL,
  price_usd REAL,reserve_usd REAL,volume24h_usd REAL,fdv_usd REAL,buys24h INTEGER,sells24h INTEGER,trades1h INTEGER,
  traders24h INTEGER,receipt_id TEXT NOT NULL,digest TEXT NOT NULL,
  PRIMARY KEY(network,address,observed_at));
CREATE INDEX IF NOT EXISTS lt_pool_obs_time ON lt_pool_obs(network,observed_at);

CREATE TABLE IF NOT EXISTS lt_venues(
  venue_id TEXT PRIMARY KEY,name TEXT,centralized INTEGER,verified_at TEXT,receipt_id TEXT);

CREATE TABLE IF NOT EXISTS lt_venue_obs(
  coin TEXT NOT NULL,observed_at TEXT NOT NULL,known_at TEXT NOT NULL,venue_id TEXT NOT NULL,venue TEXT,pair TEXT NOT NULL,
  type TEXT NOT NULL,classification TEXT NOT NULL,price_usd REAL,volume24h_usd REAL,spread_pct REAL,quote_at TEXT,
  exclusion TEXT,deviation_bps REAL,receipt_id TEXT NOT NULL,digest TEXT NOT NULL,
  PRIMARY KEY(coin,observed_at,venue_id,pair));
CREATE INDEX IF NOT EXISTS lt_venue_obs_series ON lt_venue_obs(coin,venue_id,pair,observed_at);

CREATE TABLE IF NOT EXISTS lt_dislocation_snap(
  coin TEXT NOT NULL,observed_at TEXT NOT NULL,reference_usd REAL,aggregate_usd REAL,reference_agreement_bps REAL,
  dispersion_bps REAL,max_abs_bps REAL,eligible INTEGER,excluded INTEGER,dislocated INTEGER,cex_vs_dex_bps REAL,
  seal TEXT NOT NULL,PRIMARY KEY(coin,observed_at));

CREATE TABLE IF NOT EXISTS lt_equity_obs(
  id TEXT NOT NULL,observed_at TEXT NOT NULL,known_at TEXT NOT NULL,symbol TEXT,name TEXT,underlying TEXT,share_class TEXT,
  wrapper TEXT,price_usd REAL,market_cap_usd REAL,volume24h_usd REAL,provider_updated_at TEXT,receipt_id TEXT NOT NULL,
  digest TEXT NOT NULL,PRIMARY KEY(id,observed_at));
CREATE INDEX IF NOT EXISTS lt_equity_obs_key ON lt_equity_obs(underlying,share_class,observed_at);

-- Same key, different content: kept for investigation, never silently overwritten.
CREATE TABLE IF NOT EXISTS lt_conflicts(
  tbl TEXT NOT NULL,key TEXT NOT NULL,first_digest TEXT NOT NULL,second_digest TEXT NOT NULL,detected_at TEXT NOT NULL,
  receipt_id TEXT NOT NULL,PRIMARY KEY(tbl,key,second_digest));

-- Sealed analyses with the inputs needed to recompute them.
CREATE TABLE IF NOT EXISTS lt_analyses(
  seal TEXT PRIMARY KEY,kind TEXT NOT NULL,method TEXT NOT NULL,params TEXT NOT NULL,generated_at TEXT NOT NULL,
  receipt_ids TEXT NOT NULL,result_digest TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS lt_analyses_kind ON lt_analyses(kind,generated_at);

CREATE TABLE IF NOT EXISTS lt_budget(day TEXT PRIMARY KEY,requests INTEGER NOT NULL);
`;
