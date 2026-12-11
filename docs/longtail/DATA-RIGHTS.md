# CoinGecko data rights review (LT-02, updated in LT-02-R01)

Source: CoinGecko API Terms of Service, version dated 5 September 2025, read on 2026-12-09 at `coingecko.com/en/api_terms`. Clause numbers follow that document. This is an engineering review, not legal advice. The founder must decide the open questions in §3 before any public release.

## 1. Clauses that govern this package

| Clause | What it says (summary) | How LT-02 complies |
|---|---|---|
| 04.1.1 | The licence scope depends on the selected usage plan, and the API Terms apply on every plan. | One existing Pro plan. No new subscription or licence was bought. Staging is limited to 3,000 calls per day and local use to 5,000 per day. |
| 04.1.4 | Attribution must read "Powered by Coingecko", shown prominently in a legible font no smaller than size 10, following the brand attribution guide. | "Powered by CoinGecko" is linked in the sidebar, in the footer of every view and in every API response's `attribution` field. The browser qualification checks it on all 3 engines × 3 viewports. *Open:* the clause spells it "Coingecko" while CoinGecko's own brand uses "CoinGecko". The brand casing is kept; confirm with the attribution guide. |
| 04.1.6 | Charging for products that incorporate the API is allowed. Selling, renting, leasing, sub-licensing, **re-distributing or syndicating access to the API or any part of it** is not, unless an Executed Agreement allows it. | No public endpoint. The hosted Worker sits behind Cloudflare Access (owner only), and the local server binds to loopback. Raw payloads reach only the authenticated owner: `/api/evidence/{id}` returns the hash verification and a payload excerpt of at most 120 KB for inspection. That is internal use, not redistribution. A public build would have to remove the excerpt. |
| 04.1.7.6 | No public statements about CoinGecko or its products without prior written consent. | No public statement, release, post or announcement has been made. Documentation is in a private repository. |
| 06.1 | Caching and storage are discouraged. If data is stored: (1) refresh the cache at least every 24 h; (2) use strong encryption and other security measures; (4) delete all stored data promptly if access is terminated. | (1) **Since LT-02-R01, every provider-derived row and payload expires 24 h after receipt by default**, enforced on every read and purged hourly by maintenance that needs no provider access. Scheduled collection is **disabled** by default (`LT_COLLECTION_AUTHORIZED` unset). (2) Payloads are encrypted with AES-256-GCM and the key is held separately. (4) Deletion is one command per store; see §4. |
| 06.2 | Except as expressly permitted, you may not duplicate, reproduce, copy, **store, derive from** or translate data, including hashed or transferred data. | **Not resolved; see §3.** Until written permission exists, the store holds only the 24 h cache. Longer history requires `LT_HISTORY_RETENTION_APPROVED=yes`, which may be set only after R1–R3 are settled. **Encryption, owner-only access and private staging do not override this restriction.** |

## 2. What is restricted, and where it lives

| Material | Location | Status |
|---|---|---|
| Raw provider payloads | `data/longtail/longtail.db` (local, git-ignored); the Worker's D1 only for receipts it collects itself | Encrypted. Never committed. |
| Derived observations and history | Local store; staging D1 `example-longtail-staging` | Private. Access-gated. |
| Recorded test fixtures | `test/fixtures/longtail/` | Committed in the **private** repository. Restricted. |
| Screenshots and evidence manifests showing live values | `docs/longtail/evidence/` | Committed in the **private** repository. Restricted. |
| Code, methodology, synthetic tests | Everything else | Not provider data |

`scripts/publication-lib.mjs` holds the single list of publication exclusions: the restricted paths above, plus the acceptance records and the fixture-coupled test files that embed observed values. It also harvests every distinctive live value (addresses, receipt ids, seals, chain heads, high-precision observed prices) from **every version** of the restricted material in the private history. Named public protocol constants (for example the wrapped SOL and USDC mints) are allowed explicitly.

- `node scripts/longtail-publication.mjs report` fails if any harvested value is embedded in HEAD outside the exclusions. The gate's CI mode runs it on every run.
- `node scripts/longtail-publication.mjs qualify <dir> --evidence <dir> [--commit <rev>]` first runs preflight checks and rejects a shallow checkout, an unresolvable commit or an existing output before writing anything. It then builds the candidate as a local clone with no remote, pinned to the exact source commit on a single branch `publication`. Detached checkouts are supported: nothing unfiltered remains reachable. The build removes the exclusions from every commit of that history and redacts any harvested value left in an older blob of a retained file. Preflight also rejects unavailable test dependencies: every declared dependency and every package a test file imports must be installed. The build and the bundle are produced in a staging directory `<dir>.incomplete-<pid>-<random>`, marked `INCOMPLETE`, and qualified independently from a fresh clone of the bundle: paths, embedded values, the content review below, credentials, and the test suite run on that clone. Only a fully qualified result is released, as a single directory `<dir>` containing `candidate/`, `candidate.bundle`, `publication-manifest.json` and `publication-tests.tap`. The staging directory is completed first and then renamed to `<dir>` in one atomic step, so `<dir>` is either absent or a complete release (LT-02-R04). Any failure (dependencies, an interrupted build or bundle, a scanner failure, a verification failure or a failed publish) removes the staging directory. Nothing exists at `<dir>` afterwards, and a *NOT qualified* manifest records the failing phase. A run killed before it finishes can leave only the marked staging directory, which the next run for the same output removes (LT-02-R03). The manifest records counts and fingerprints. Values are never printed.
- **Reproducibility.** The candidate's commit and tree ids are deterministic: they derive only from the source commit, the exclusion list and the harvested values, because the rewrite keeps commit metadata. Rebuilding the same source reproduces them in any environment. Bundle bytes are environment-specific: they depend on the git version and its pack and bundle format. The bundle's SHA-256 identifies that file only, so compare artifacts across environments by verified candidate head and tree.
- `node scripts/longtail-publication.mjs verify <dir> --evidence <dir>` runs the same acceptance check as the library (`checkRelease`, then `verifyRelease`). A release is accepted only if every component is present and unchanged (LT-02-R05):
  - The directory is not a staging directory and holds exactly the four entries, of the right types.
  - The manifest records a qualified, published release: a passing independent qualification, the layout, the candidate head and tree, the bundle SHA-256 and the test record SHA-256.
  - The test record matches its digest and shows a complete passing run with the manifest's counts.
  - The bundle matches its digest and holds exactly the candidate branch at the manifest head and tree.
  - The delivered candidate is at that head and tree, with only that branch, no remote and an index equal to the qualified tree. It has no configuration beyond a fresh build, no hooks and no overrides under `.git/info`.
  - Every delivered file is hashed and compared with the tree in the bundle, so modified, missing, mode-changed, unexpected, untracked and ignored files are all rejected.

  Inspecting a release never runs its hooks, filters or monitors. The test suite then runs again from the bundle. These checks prove that a release is complete and internally consistent; they do not prove who produced it, since releases are not signed. `verify <artifact.bundle>` checks a bare bundle's content only; that is not a release check.
- **Content review beyond paths and values.** Every reachable blob is also reviewed for media and for observation phrasing.
  - Media means images, screenshots, video and PDFs, detected by content signature or extension, plus SVGs that embed raster images.
  - Observation phrasing means a line stating a market amount next to a market term, the shape of a paraphrased observation.
  - Each media blob, by SHA-256, and each such line, by fingerprint, must be listed in `docs/longtail/publication-review.json` with a human-review reason. The ledger stores no reviewed text. Anything unreviewed fails both `report` and `qualify`.
  - Millisecond-precision instants recorded from provider responses are harvested and scanned like other live values.
- `scripts/public-release-check.mjs --report` still reports restricted paths in the private history. The current verdict is *NOT releasable: restricted CoinGecko material present (private repository use only)*, which is correct while the repository stays private.

## 3. Decision requirements before any public release

Public release stays blocked until **every** item below is resolved and the written evidence is filed with the release record. "Written" means an email or letter from CoinGecko (Gecko Labs Pte. Ltd.), or an Executed Agreement as defined in the API Terms. Under the Terms, an Executed Agreement prevails over them where the two conflict. A founder decision alone settles only R6 and R8.

| # | Requirement | Clause | Evidence that settles it | If not obtained |
|---|---|---|---|---|
| R1 | **Storage of derived observations.** CoinGecko confirms that the plan permits storing time-stamped derived observations (pool reserves, prices, volumes, venue quotes, tokenized-equity prices) for **60 days**, beyond the 24-hour refreshed cache in 06.1.1. | 06.1.1, 06.2 | Written confirmation naming the data classes and the 60-day period, or an Executed Agreement | Public builds limit storage to a cache refreshed within 24 h and disable the history panels (survival, migration, dispersion, persistence, convergence, corporate-action flags) |
| R2 | **Derivation from stored data.** Confirmation that computing and displaying analytics *from stored history* (survival rates, half-life, dispersion series) is permitted. 06.2 also covers "derive from". | 06.2 | The same written confirmation as R1 must cover derived analytics explicitly | As R1 |
| R3 | **Retention of payload hashes and encrypted payloads.** *(Fallback enforced in code since the LT-RELEASE-01 closure; §6.)* Confirmation that keeping SHA-256 hashes of responses (06.2 names "hashed" data), and AES-256-GCM encrypted raw payloads for 14 days for audit and recomputation, is permitted. | 06.1.2, 06.2 | The same written confirmation, covering hashes and encrypted payloads | Payload retention is set to 0 (receipts become `not-retained`) and recomputation is limited to stored-observation analyses |
| R4 | **Display to third parties.** Confirmation that showing derived analytics and stored history to users outside the entity is *not* re-distributing or syndicating "access to the Coingecko API or part thereof". | 04.1.6 | Written confirmation, or an Executed Agreement covering redistribution | No public access. Owner-only staging continues |
| R5 | **Raw payload exposure.** The Evidence Inspector's payload excerpt (up to 120 KB of raw provider JSON) must be removed or reduced to hashes in any public build. Since LT-02-R01 the read-only qualification identity already receives no excerpt (tested). | 04.1.6 | Engineering change, plus a test asserting no raw payload body in public responses | Release blocked |
| R6 | **User agreement and privacy policy.** Before anyone outside the entity uses the product: a binding user agreement and privacy policy that (a) identify the CoinGecko API as CoinGecko's property; (b) bind users to terms no less protective of CoinGecko; (c) exclude CoinGecko's liability; (d) state that AFTERMARKET assumes full responsibility; (e) set out personal-data handling to at least CoinGecko's Privacy Policy standard; (f) make AFTERMARKET solely responsible for data-accuracy disclosures and volatility warnings. | 07.1 | Founder-approved documents, published and linked from the product | Release blocked |
| R7 | **Public statements.** Prior written consent from CoinGecko for any public statement about CoinGecko or its API: competition submission text, website copy, social posts, the "Powered by CoinGecko" attribution aside. A competition's own terms count only if they expressly grant it. | 04.1.7.6 | Written consent, or competition terms quoted in the release record | Public material must not name or describe CoinGecko beyond the required attribution |
| R8 | **Attribution form.** Confirm the casing ("Coingecko" in the clause, "CoinGecko" in the brand guide), prominence and minimum size (≥ size 10, legible font) against the current attribution guide. | 04.1.4 | Founder sign-off against the guide; the browser qualification already checks presence on every view | Use the clause's exact string |
| R9 | **Plan scope.** Confirm that the selected Pro plan's description on CoinGecko's pricing page permits the intended public or commercial use. | 04.1.1 | Plan description captured and dated in the release record | Release blocked |
| R10 | **Repository publication.** If source is published: only the output of `node scripts/longtail-publication.mjs qualify <dir>`, with a manifest verdict of *sanitized artifact independently qualified* (zero excluded paths, zero embedded live values, zero unreviewed media or observation phrasing, clean credential scan, suite passing on a fresh clone of the artifact bundle), after the founder's licensing decision (AGENTS.md §10). | 04.1.6, AGENTS.md §10 | Publication manifest attached to the release record | Repository stays private |

Owner-only staging use (current state) is not public release and needs none of R1–R10. It still follows 06.1 (encryption, deletion on termination) and the restricted-path controls in §2.

## 4. Deletion procedure (06.1.4)

```sh
# Local
rm -f data/longtail/longtail.db data/longtail/payload.key data/longtail/backup-*/ -r
# Staging (Cloudflare dashboard or API, founder action)
#   delete D1 database example-longtail-staging
#   delete D1 database example-longtail-artifacts
#   delete Worker example-longtail-staging
```

## 5. LT-RELEASE-01 licensing verdict (2026-12-10): CONDITIONAL

Sources were re-read on 2026-12-10:
- **CoinGecko API Terms**, version dated 5 September 2025. They are unchanged since §1, and clauses 04.1.4, 04.1.6, 04.1.7.6, 06.1 and 06.2 are present as summarized.
- **The competition track listing**, *Long Tail: Analytics, Data & Media with Coingecko Data* on superteam.fun. It requires a live app or demo link, a public repository, a video of at most 3 minutes, CoinGecko data as a core component, and attribution per the guide wherever CoinGecko data is shown. It encourages building in public and tagging @coingecko_api. Its FAQ says "A static site that calls the API, with caching, is fine." Complimentary hackathon keys must not be shared, sold, published or resold. Prize plans follow the API Terms.
- **The CoinGecko brand attribution guide.** It offers "Data provided by Coingecko", "Price data by Coingecko", "Source: Coingecko" or "Powered by Coingecko API" linking to the API page, placed near the data, without implying partnership.

Neither the paid plan nor the competition grants extended retention, redistribution or public-statement consent beyond what is quoted above.

| Use | Verdict | Basis | Release configuration |
|---|---|---|---|
| API data usage (owner, private) | **Permitted** | 04.1.1, existing Pro plan | Unchanged |
| Public display in the competition demo | **Conditional** | The track requires a public live demo with attributed CoinGecko data and accepts caching. 04.1.6 forbids redistributing *access*. | Live views only; no raw payloads (R5); terms and privacy linked (R6); written confirmation requested (R4) |
| Commercial use | **Unconfirmed** | 04.1.6 allows charging for products incorporating the API, subject to plan scope (04.1.1) | None until R9 is confirmed |
| Historical retention beyond 24 h | **Not permitted without written permission** | 06.1.1, 06.2 | 24 h retention (`LT_HISTORY_RETENTION_APPROVED` unset); history views show unavailable |
| Derived analytics from live responses | **Conditional** | The display purpose of the plan; 06.2 "derive from" is not expressly waived | Shown with attribution; confirmation requested (R2) |
| Derived analytics from stored history | **Not permitted without written permission** | 06.2 | Disabled beyond 24 h |
| Raw payload retention, encrypted or not | **Not permitted without written permission (R3)** | 06.2 covers storage, including hashed data; encryption (06.1.2) is a condition of storage, not a grant of it | Zero-payload fallback enforced in code: no payload is stored unless `LT_PAYLOAD_RETENTION_APPROVED=yes` (§6) |
| Hashes and receipts | **Unconfirmed; kept within the 24 h cache only** | 06.2 names hashed data | SHA-256 and receipt metadata, purged after 24 h; no raw excerpt in any non-owner view; R3 asked |
| Attribution | **Required; current form needs R8 sign-off** | 04.1.4 and the guide | "Powered by CoinGecko", linked to coingecko.com/en/api, next to every view and in every response |
| Public repository contents | **Code, methodology, synthetic tests: permitted. Fixtures and evidence with live values: excluded** | 04.1.6, 06.2 | Only the qualified sanitized artifact, in a new repository (never this repository's history); license decision first |
| Competition demonstration | **Conditional** | Track rules plus the rows above; 04.1.7.6 for any statement beyond the attribution | Public-profile Worker (implemented; not deployed: founder) plus R4, R6, R7 |
| Scheduled collection | **Disabled** | 06.1, 06.2 | `LT_COLLECTION_AUTHORIZED` unset |

## 6. Data classes and the fail-closed configuration (LT-RELEASE-01 closure)

This section reconciles §5 with the R3 fallback. Encryption is a condition the terms set on storage (06.1.2). It is not a permission to store, and nothing here claims CoinGecko approval.

| Class | What it is | Where | Kept | Status without written permission |
|---|---|---|---|---|
| Permitted live processing | A provider response fetched to answer a request, used in memory and discarded | Worker memory; the client's in-process cache | The request; in-process cache entries at most 60 s | Within the plan's display purpose (04.1.1); R2 asks for confirmation of derived display |
| Temporary caching | Derived observations (pool reserves, prices, volumes, venue quotes) stored so views can answer without refetching | D1 store | At most 24 h, refreshed, purged hourly, expired on every read (06.1.1) | The only stored provider-derived data. History panels show unavailable beyond it |
| Persistent payload storage | Raw provider responses, encrypted (AES-256-GCM) | D1 store, only with `LT_PAYLOAD_RETENTION_APPROVED=yes` | **None by default**. Even with approval, the retention window still applies (24 h, or 14 days if R3 grants it) | **Off.** Receipts are `not-retained`; payload-based recomputation reports `not-reproducible` with the reason |
| Derived observations beyond 24 h | History series (survival, dispersion, persistence) | D1 store, only with `LT_HISTORY_RETENTION_APPROVED=yes` (staging only; ignored by the public profile) | None by default | **Off** (R1, R2) |
| Evidence hashes | SHA-256 of each response, with receipt metadata and the chain record; never the content | D1 store | At most 24 h | Kept inside the cache window and purged with it; R3 asks whether they may be kept longer |

**Fail-closed configuration.**
- **Both Worker profiles.** `LT_PAYLOAD_KEY` is ignored unless `LT_PAYLOAD_RETENTION_APPROVED=yes`, so a bound key alone stores nothing (tested). The public profile's only required secret is `CG_API_KEY`.
- **Public profile.** Retention is fixed to the 24 h cache. Collection never runs. Admin and write requests are refused. Every provider call needs durable budget admission first; without it nothing is sent (503 or 429).
- **Private staging.** The deployed staging version (51e9f37d) predates this gate. It holds encrypted payloads for at most 24 h for owner audit, purged hourly. Applying the fallback there takes a founder decision: redeploy the corrected build, or remove `LT_PAYLOAD_KEY`. Either way, new receipts become `not-retained` and new chain links lose payload-key authentication (the tested LT-02 keyless path).
- **Local owner tool.** It keeps its current behavior: loopback only, owner only, key file outside the repository.

The consolidated written request is [release/COINGECKO-PERMISSION-REQUEST.md](release/COINGECKO-PERMISSION-REQUEST.md). The draft user terms and privacy notice (R6) are in [release/TERMS-AND-PRIVACY-DRAFT.md](release/TERMS-AND-PRIVACY-DRAFT.md).
