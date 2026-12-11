# Long Tail methodology (LT-02, remediated in LT-02-R01 and LT-02-R03)

Every output is deterministic, computed from stored or live CoinGecko observations only, and sealed with SHA-256 over `{kind, method, body, source receipt hashes}`. Missing inputs are reported as missing. Nothing is interpolated, estimated or substituted. None of these outputs is a rating, a forecast, a trading signal or an executable price.

Method identifiers are versioned. A change to any rule below changes the identifier.

## 1. Persistence (`longtail-store-v2`)

| Concern | Rule |
|---|---|
| Receipts | One receipt per provider response: resource, request and receive times, HTTP status, bytes and SHA-256 of the payload. The API key is never part of a receipt. |
| Chain | `chain = sha256(prev ‖ id ‖ sha256 ‖ receivedAt ‖ resource)`, starting from 64 zeros. `seq` is unique, and writers retry on collision. `verify` re-hashes every retained receipt and checks that contiguous receipts link. |
| Chain authentication (LT-02-R03) | With a payload key, an HMAC-SHA256 key derived from it (`lt-chain-authentication-v1`; never stored in the database) authenticates two kinds of records. **Checkpoint** (`lt_meta.chain_checkpoint`): the newest sequence number and its link, or, once the newest receipt has expired, a keyed epoch value derived from the sequence number only. It also records where checkpointing began (`base`). **Anchors** (`lt_chain_anchors`): one per retained receipt that follows a retention gap, stating the receipt's own previous link and the first removed sequence number. Verification requires every gap to carry a valid anchor whose start matches the walk, and the newest link (or the epoch) to equal the checkpoint. Changing, removing or replacing the final link, an interior link, an anchor or the checkpoint therefore fails, as do receipts beyond the checkpoint or a checkpoint ahead of them. An append starts only from the authenticated checkpoint after re-hashing the newest receipt, writes the new checkpoint in the same atomic batch as each chunk of receipts (a guard aborts the batch if the checkpoint changed since it was read), and is refused if the tail does not verify. After the newest receipt expires, the next receipt continues from the keyed epoch, never from an expired link. Results: `ok` (no inconsistency found) and `verified` (`ok`, with the tail and every gap authenticated). The interface shows *verified* only for `verified`. **Without a key** the tail cannot be authenticated: `verified` is always false and the tail is reported `unverified`; gaps are counted as unattested; appends after an expired head continue from a public epoch value derived from the sequence number only. **Keyless writes release the checkpoint (LT-02-R04).** Any write without the key (an append, or maintenance that deletes expired receipts) replaces the checkpoint with a *released* marker that holds only a sequence number and no hash, so a checkpoint link can never outlive its receipt because the key is missing. Anchors are kept only for retained receipts. A released checkpoint is reported `unverified` even after the key returns. Keyed appends stay refused until keyed maintenance re-checkpoints the store as at an upgrade: receipts written before the new checkpoint are never reported verified, and *verified* returns once they have expired. The released marker keeps the last keyed checkpoint as `prior` while it holds no hash of a removed receipt. Before re-checkpointing, keyed maintenance checks the retained receipts against `prior`, so tampering that happened while the key was present cannot be hidden by keyless writes. **Integrity failures are sticky (LT-02-R05).** All checkpoint changes go through one set of transitions. Any keyed verification failure found by a write or maintenance operation (init, append, retention, backup, restore, a failing `prior`, an inconsistent legacy chain) is recorded at once in `lt_meta.chain_failure`, from a single consistent read of the chain. No operation removes or replaces that record: appends, with or without the key, are refused. No checkpoint is re-established. Backups carry the record and restores keep it. Retention still deletes expired data. There is no automatic recovery: recovering means restoring an earlier intact backup into a new store, which is a founder-controlled operation. Reads (`verifyChain`) report failures but do not record them. **Concurrent writers (LT-02-R06).** Every append, keyed or keyless, and every transition that writes a keyed checkpoint or anchors commits only behind a guard inside its own atomic batch. The guard requires both that the checkpoint is unchanged since it was read and that no integrity failure is recorded, so an append that read the chain before another writer recorded a failure aborts as a whole and writes nothing. Batches committed before the failure was recorded stay whole and consistent. Retention's release step does not require the absence of a failure, so expired data is still removed after one. **Atomic state guard (LT-02-R07).** A writer derives sequence numbers and checkpoint transitions from the checkpoint, the failure record, the `chain_seq` watermark and the retained receipts, all read from one snapshot. Its batch commits only if, at commit time, the checkpoint and watermark are unchanged, the receipt count is unchanged (no append or retention in between) and no failure is recorded. Every new sequence number must also exceed both the watermark and every retained number. Any change aborts the batch, and the writer retries from current state, up to 24 times. Every append raises the watermark, and nothing lowers it, so sequence numbers increase strictly in commit order and are never reused after retention. **Missing checkpoints (LT-02-R08).** Only the first initialisation of a fresh or v1 store creates a checkpoint record: genesis or bootstrap with the key, a released marker without it. A v1 store is recognised by having no v2 schema. Every other operation leaves a missing checkpoint missing. With the key, that is a verification failure, recorded by the first write or maintenance operation. Without the key, it is reported unverified and nothing is created: a keyless operation cannot tell a removed checkpoint from a legitimate state, so it may never turn one into a released checkpoint that keyed maintenance would then re-establish. A v2 backup without a checkpoint is refused by a keyed restore and restored without one by a keyless restore; the target's own initial record never stands in for it. A keyless store keeps its released marker through all its writes, and the key arrives through keyed maintenance. A v2 store written without a checkpoint record by LT-02-R03 to R06 code fails closed when the key arrives. **Limitation (accepted for the competition threat model):** anyone able to write the database directly can also delete the failure record, which is equivalent to rolling back the store. Removals of receipts while the key is unavailable cannot be told apart from keyless retention. A store opened with the wrong key fails verification, and the first write or maintenance operation records that failure permanently. restoring an entire earlier store state (checkpoint and rows together) is indistinguishable from a legitimate restore of an earlier backup. Detecting that requires an external monotonic anchor, which is not provided. |
| Hash-only links (bounded) | No hash-only record of an expired receipt is kept. The v1 link records (`lt_chain_gaps`) are dropped on upgrade, and only their highest sequence number is kept so numbering continues. An anchor holds the previous link of a *retained* receipt, the same value as that receipt's own `prev_chain`, and is deleted with it. An epoch checkpoint holds keyed values derived from sequence numbers. Each hash derived from provider data therefore leaves the store no later than the receipt that carries it: 24 h by default. Hashes are treated as provider-derived data under 06.2 and are **not** assumed exempt from licensing restrictions. |
| Upgrade from v1 | A v1 store reports uninitialised (503) until authorised maintenance runs `init`. That run checks the legacy receipts for internal consistency, creates the checkpoint at the current head (or an epoch after an expired head), anchors legacy gaps as *unknown origin*, and drops `lt_chain_gaps`. Receipts at or before the checkpoint's `base` are never reported verified: their tail at upgrade time cannot be authenticated. The chain reports `verified` once they have left the retention window. An inconsistent legacy chain is not checkpointed: initialisation fails and appends stay refused. |
| Payloads | Sealed with AES-256-GCM over gzip, using `id:sha256` as associated data. They are opened only to re-verify the hash or to recompute an analysis. The key lives outside the database (`data/longtail/payload.key` mode 0600 locally, a Worker secret at the edge). |
| Observation time | Each row keeps two times: the provider's `observed_at` and our knowledge time (`known_at` = receipt time). History queries cut off on knowledge time, so a later backfill can never change an earlier result (no look-ahead). |
| Deduplication | The key is the natural identity plus the observation time. The digest covers the key and the observed content only; derived fields are excluded. A repeated identical observation is counted as a duplicate and not stored again. |
| Conflicts | The same key arriving with a different digest is recorded in `lt_conflicts` with both digests. The original row is kept. Conflicts are never overwritten silently. |
| Retention | **Default: the 24-hour provider cache window** (CoinGecko terms 06.1.1). Payloads and every provider-derived row expire 24h after receipt: observations, snapshots, the pool registry, venue classifications, conflicts, analyses and receipts. Extended history (payloads 14 days, observations 60 days) is enabled only by `LT_HISTORY_RETENTION_APPROVED=yes`, which requires a verified provider permission and founder approval. Run records hold no provider data and keep 60 days. |
| Expiry on read | Every read applies the cut-off at the current clock, whether or not maintenance has deleted the rows: `receipt()` returns nothing past the window and never decrypts an expired payload, `receipts()` reports the effective `expired` state, history windows are clipped at the cut-off and report `clipped`, venue classifications and analyses past the cut-off are ignored, and recompute of an expired analysis answers `expired`. |
| Maintenance | Runs in the first cron slot of every hour **independently of provider availability** (no credential needed, no provider call): retention, then interrupted-write recovery. Exactly the expired receipts are deleted; fresh receipts are never removed because of their position in the sequence. The same cut-off applies with or without a key: an unavailable key never extends retention, and without a key the checkpoint is released in the same atomic batch that deletes the receipts. With a key, the same atomic batch writes the anchors and checkpoint that cover the new gaps, but only if the chain verified beforehand. Deletion never waits on integrity: if verification fails, the expired rows are still removed, no anchor is written and verification keeps failing. |
| Collection | Disabled by default in the Worker and the local CLI. It requires `LT_COLLECTION_AUTHORIZED=yes` and a configured key. |
| Backup and recovery | NDJSON per table plus a manifest holding the row counts, the cut-offs applied, the SHA-256 of the stream and the chain verification of the backed-up content. Backups leave out expired rows and strip expired ciphertext. The chain travels as its anchors and checkpoint, re-planned for the receipts that remain. A restore refuses any non-empty target table, re-verifies the manifest hash, re-applies the cut-offs **at restore time** (an old backup never resurrects expired data), authenticates the chain with the restoring store's key and fails closed. A v1 backup's link records contribute only their sequence numbers. The target keeps its own store version. **Restore validation (LT-02-R09).** The whole backup is validated before the target is read or written; a rejection writes nothing. The manifest must state a supported store version (`longtail-store-v1` or `longtail-store-v2`) explicitly, and that version must agree with the body. The body's `store_version` row must equal it, and the body's tables and metadata keys must be those the version can carry: v1 carries link records and no checkpoint, anchors or failure record; v2 carries no link records. The manifest's digest, line count, per-table counts and (v2 only) chain summary must also agree with the body; a summary stating a verified chain requires a keyed checkpoint. Every line must be a well-formed record with scalar values. Sequence numbers must be unique positive integers, and checkpoint, watermark and failure records must be well formed. Every row must fit the target schema (known columns, required values present), so no insert can fail part-way. The restore drill validates a backup before it creates its target. A v1 backup restored without the key receives a released marker, as at a v1 upgrade, so the key can later re-checkpoint it as legacy. A well-formed backup whose chain fails authentication is still recorded as a failure in the target (LT-02-R05). **Source schema (LT-02-R10).** Before any target is opened or modified, every row is checked against the schema of the store version that wrote it. The check requires known columns only; required values present and non-null; text, integer and real values of the declared type; and unique primary, composite and unique keys within the backup (duplicate receipt IDs included). The v2 schema has not changed since LT-02-R03, and the data tables are identical in v1 and v2; a test checks the description against the schema itself. Compatibility with the target's own schema remains a separate, read-only check. |
| Interrupted writes | A run is marked `writing` before any data. Each batch is atomic (SQLite transaction or D1 batch), and receipts and the checkpoint commit together. After an interruption the committed batches stay, the rest is absent, and the chain still verifies. A torn state from a non-atomic writer (receipts beyond the checkpoint, or a checkpoint ahead of the receipts) fails verification, blocks appends and is reported by `recover()`, never repaired. `recover()` marks runs left `writing` for 15 minutes as `interrupted`. Replaying the same run is idempotent: receipts and observations deduplicate by key. |
| Budget | Provider calls are reserved per UTC day in `lt_budget` with one atomic statement: `INSERT … SELECT … WHERE n ≤ limit ON CONFLICT DO UPDATE … WHERE requests + n ≤ limit`. The first reservation of a day is checked like any other, concurrent reservations cannot overshoot, and invalid amounts or limits are rejected. A refused reservation records `BudgetExceeded`. |
| Qualification identity | The read-only service token may reach only an explicit allowlist (static assets, health, networks, the three history views, store, analyses, evidence and recompute) with GET or HEAD. Under it: no provider call, no budget reservation, no persistent write (history analyses are not recorded) and no payload excerpt. Owner authentication is unchanged. |
| Initialisation | Request handling never creates the schema. Opening the store touches nothing. Denied, read-only and owner read requests against an uninitialised database answer 503 and create no table or row. The schema is created only by an authorized maintenance operation: the scheduled maintenance slot or the owner's `POST /api/admin/init` (with the admin header), which is idempotent. Local stores are initialised by explicit operator commands. |

## 2. Observatory history (`longtail-history-v3`)

- **Survival cohort.** Each hourly observatory run adds up to 12 of its newest pools to the tracked set. Tracked pools are refreshed through `pools/multi` (at most 30 per request) at 1h, 6h, 24h and 72h after first observation.
- **Pool state at a horizon** comes from the stored observation closest to the target time, within a tolerance of ±20 min, ±36 min, ±140 min and ±430 min respectively:
  - `active`: traded during the last hour and reserve ≥ $1,000;
  - `dormant`: the provider reported zero trades on both sides during the last hour and reserve ≥ $1,000;
  - `activity-unknown`: reserve ≥ $1,000 but the last-hour trade count was not reported. Alive, activity unknown. **Never counted as dormant.**
  - `depleted`: reserve < $1,000;
  - `unobserved`: no observation inside the window. The state is unknown. **This is never counted as dead.**
  - `pending` or `not-mature`: the horizon has not yet elapsed.
- **Survival** = (active + dormant + activity-unknown) ÷ observed. Unobserved pools are excluded from both the numerator and the denominator, and their count is reported next to the rate.
- **Active share** = active ÷ (active + dormant): only pools whose last-hour activity was reported. Each rate carries its numerator, denominator and the excluded counts (`denominators`).
- **Liquidity migration** = each DEX's share of observed reserve per UTC hour, using the latest observation per pool in that hour. An hour with no observation is a gap, and gaps longer than 2h are drawn as breaks.
- **Development curve** = median reserve, median 24h volume and the share that traded in the last hour (over observations with reported activity; `activityObservations` is the denominator), grouped by pool-age bucket (0–1h, 1–3h, 3–6h, 6–12h, 12–24h, 24–48h, 48–72h, 72–168h). An empty bucket is labelled unobserved.

## 3. Dislocation (`market-dislocation-v3`)

### Venue classification
- `verified-cex` or `verified-dex` when CoinGecko's own `/exchanges/{id}` record states `centralized`. Verification is cached per venue and refreshed slowly (8 venues per run).
- `heuristic-*` when only name and identifier patterns are available.
- `conflict` when the heuristic and the provider record disagree. A conflicting venue is excluded from the reference.
- An exchange that is not found (404) is stored as unverified and is never assumed to be either type.

### Eligibility
A ticker joins the reference only if every rule passes. The first rule that fails is reported as the exclusion reason:

1. not flagged stale;
2. not flagged anomalous;
3. USD price present;
4. 24h volume present and > 0;
5. quote timestamp present and valid, not more than 5 minutes in the future, and at most 6h old;
6. 24h volume ≥ $1,000;
7. bid–ask spread at most 2%;
8. classification is not `conflict`.

When several markets share the same venue and pair, they are labelled `#1`, `#2` and so on. They are not merged, and their history is excluded from persistence statistics.

### Reference price
- The reference is a capped volume-weighted median of eligible USD prices. 24h volume is first **aggregated per stable venue identity** (the provider exchange id, or the normalized venue name when no id exists). No venue may carry more than 25% of the weight across all of its markets; any excess is redistributed pro rata among uncapped venues, repeating until stable. A venue's capped weight is split over its markets in proportion to volume.
- **Fail closed.** With fewer than four distinct eligible venues (1 ÷ 25%), no weighting can respect the cap. The engine then publishes no reference, no deviations and no dislocation states: every eligible market is `unassessed` and the reason is reported. The CEX and DEX segment references follow the same rule.
- The reference is compared with CoinGecko's aggregate `current_price`. Agreement means a difference of at most 200 bps; anything wider is reported as `divergent`, never hidden.
- **No stock-exchange reference price is used for any asset.** No authorized equity price source is configured.

### Deviation and anomalies
- Deviation is measured in bps from the reference.
- Robust z = (dev − median) ÷ (1.4826 · MAD). When MAD = 0, the mean absolute deviation, rescaled to the same units, is used instead.
- In stored history, a venue observation is an anomaly when |z| > 4 or |dev| > 500 bps.
- A venue is *dislocated* when |dev| ≥ the threshold (50 bps by default) and it is eligible.

### History
- **Dispersion:** P10–P90 deviation range and maximum |deviation| for each stored snapshot.
- **Persistence:** the run length of consecutive snapshots in which the same venue stays dislocated in the same direction.
- **Convergence:** the AR(1) coefficient φ fitted to adjacent-snapshot deviations, giving half-life = ln 0.5 ÷ ln φ snapshots, converted to hours. It is reported only when 0 < φ < 1, with at least 6 observations and 5 regularly spaced pairs (each gap within ±50% of the median gap). Otherwise the result is `not convergent` or `insufficient data`.
- Every anomaly links to the receipts that produced it.

## 4. Tokenized equities (`tokenized-equities-v3`)

- **Identity.**
  - The underlying company is taken from provider naming.
  - The share class (A, B, C, preferred, ADR) is parsed explicitly.
  - Grouping key = underlying | class. Two classes of the same company are never compared.
- **Issuer** is the wrapper brand (xStocks, bStocks, Ondo, …). `issuerBasis` records that it was derived from provider naming and not from an issuer filing; `identity.verification` is `parsed-unverified`.
- **Exclusions before comparison**, each with its reason:
  - issuer unidentified (no recognised wrapper brand);
  - quote timestamp missing, invalid, more than 5 minutes in the future, or more than 6h old at observation;
  - no USD price, or untraded (below $1,000 of 24h volume);
  - ambiguous: several tokens for the same issuer, wrapper and share class.
- **Wrapper ratio and corporate actions are separate, unverified fields.** No issuer disclosure or corporate-action source is configured. Comparable wrappers are assumed 1:1, so the spread is reported as **apparent dispersion**, never as a market dislocation.
- **Unit normalization.**
  - When a wrapper's price ratio to the group median falls within ±3% of 2, 3, 4, 5, 10, 20, 25, 50 or 100, or of their reciprocals, the wrapper is classified `unit-mismatch` and its implied ratio is recorded.
  - It is **not** rescaled into the dispersion, because a ratio inferred from prices is not an issuer-stated unit.
- **Compatibility.**
  - `compatible`: within 20% of the median and traded.
  - `unit-mismatch`: matches one of the ratios above.
  - `unexplained-divergence`: more than 20% off with no ratio match.
  - `untraded`: below $1,000 of 24h volume.
  - **Only compatible wrappers enter dispersion.** Incompatible wrappers are listed with their reason (`unit ratio unverified`, `unexplained divergence`) and are never reported as pricing dislocations.
- **Corporate-action suspicion.** A compatible wrapper whose price ratio to its group changes by a unit ratio between stored snapshots is flagged `suspected corporate action` (`verified: false`) for manual review. Stale, undated and unidentified observations never enter the ratio series. It is a flag, not a confirmed event.
- **Premium to primary listing** is always `unavailable`.

## 5. Market Fingerprint (`market-fingerprint-v2`)

- **Hourly series.** Points are assigned to their UTC hour and sorted. Within an hour the latest provider timestamp wins. Several points sharing that timestamp are kept only if identical; otherwise the hour is a conflict and is left out. The result does not depend on provider ordering.
- **Window** = a span of hours ending at the latest observed hour. Gaps reduce coverage; they never widen the window.
- **Coverage** reports candles, span, missing hours (never negative), the longest gap, duplicates resolved and conflicting hours excluded.
- **Returns** are log returns between adjacent hours only. Gaps break the series and are never bridged.
- **Comparison** restricts both markets to their shared hours, re-measures every dimension on that common set and correlates only returns between adjacent shared hours. Profiles over different windows are never compared.

## 6. Evidence and recomputation

- `/api/evidence/recompute/{seal}` re-derives a stored analysis. Depending on the analysis kind, it uses either the decrypted, hash-verified receipt payloads (observatory, dislocation, equities) or the stored observations under the original knowledge cutoff (history). A history seal carries the retention floor in force when it was sealed (`floor`) and the earliest instant it read (`readFrom`). Recompute pins that floor, so the moving retention clock alone never changes a seal. Once the current cut-off passes `readFrom`, recompute answers `expired`. A window that was clipped at the cut-off therefore expires as soon as the cut-off moves. History seals made before `longtail-history-v3` answer `method-superseded`. Live dislocation recompute does not duplicate a chain already recorded as missing.
- The result is one of:
  - `reproduced`: the new seal equals the stored seal;
  - `mismatch`, with both seals shown;
  - `not-reproducible`: a payload has expired or was not retained, and the reason is given;
  - `expired`: the analysis is past the retention window;
  - `method-superseded`: sealed under an earlier method version (the current version is named);
  - `unknown-seal`.
- The Evidence Inspector shows each receipt's chain position, its payload state (`sealed`, `expired`, `not-retained`) and whether its hash verified.
