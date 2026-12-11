# AFTERMARKET Long Tail

Lifecycle intelligence for long-tail crypto markets: launchpad survival, liquidity resilience and comparable-market research, built on the CoinGecko API.

Powered by CoinGecko: <https://www.coingecko.com/en/api>

**Live application:** <https://aftermarket-longtail-public.blockchain-d7e.workers.dev>

## Research experiences

- **Launchpad Survival Observatory**: newly listed pools on a network, their age, liquidity and survival bands, with history from stored snapshots only.
- **Market Fingerprint**: a market's hourly behaviour profile, with explicit coverage and missing hours, and comparison with a second market on shared hours.
- **Venue Dislocation**: venue prices against the provider aggregate, one vote per venue identity, with classification rules shown.
- **Tokenized equities**: tokenized-stock markets against their reference, from the same evidence.
- **Evidence**: every provider response is receipted by SHA-256 in a hash chain; analyses carry a seal that can be recomputed.

Missing data is shown as missing. Values are never interpolated or invented. Prices from the provider are observations, not advice.

## Run locally

Requires Node.js 22.16 or later (below 23).

```sh
npm ci
CG_API_KEY=<your CoinGecko API key> CG_API_PLAN=pro npm run longtail   # http://127.0.0.1:4180 (LT_NO_STORE=1 for live-only)
npm test
```

The API key stays on the server. It is never sent to the browser, written to disk or logged.

## How the CoinGecko API is used

CoinGecko data is the core of every view. The server calls only an allowlisted set of CoinGecko Pro API endpoints, with the key server-side:

- `/onchain/networks/{network}/new_pools` and `trending_pools`: the cross-section behind the Observatory (pool age, reserve, turnover, venue concentration).
- `/onchain/networks/{network}/pools/{address}`, `pools/multi/...` and `pools/{address}/ohlcv/hour|day`: pool detail and hourly series for the Market Fingerprint.
- `/onchain/networks/{network}/tokens/{address}/pools`, `/coins/{id}/tickers`, `/coins/{id}` and `/exchanges/{id}`: venue prices and venue classification for Venue Dislocation and the tokenized-equities board.
- `/coins/markets`, `/coins/{id}/market_chart`, `/search` and `/onchain/networks`: comparison series, lookup and network list.

Every response gets a receipt (resource, time, status, size and SHA-256) in a hash chain. Analyses are sealed so they can be recomputed. Derived values are cached for at most 24 hours. Raw responses are not stored. Data is attributed "Powered by CoinGecko" with a link wherever it is shown.

## How Solana is used

Solana is the default network and the focus of the research. The Observatory reads new and trending Solana DEX pools: pool and token addresses, launch times, reserves and the DEX each pool trades on. The Market Fingerprint profiles a Solana pool's hourly behaviour. Venue Dislocation compares Solana DEX venues for a token, including tokenized equities issued on Solana, against centralized venues and the provider aggregate. Solana addresses are shown as they appear onchain. Other networks are available for comparison.

## Screenshots

Captured on 11 December 2026 from the live public deployment, showing observed CoinGecko data at that time.

![Long Tail Observatory: Solana pool age against reserve, turnover by age band and venue concentration](docs/screenshots/observatory.png)

![Market Fingerprint: hourly OHLC of a Solana pool with explicit coverage (168 of 168 hours, 0 missing) and a seal](docs/screenshots/fingerprint.png)

![Market Dislocation Engine: venue deviation from a venue-capped reference for a tokenized equity](docs/screenshots/dislocation.png)

## Profiles

- `edge/longtail/worker.mjs`: private staging Worker behind Cloudflare Access.
- `edge/longtail/public-worker.mjs`: public read-only Worker. It allows anonymous GET only, has no admin routes, withholds provider payloads, applies a per-client rate limit and a daily provider budget, keeps at most 24 hours of provider data and never runs scheduled collection.

Build either with `node scripts/build-longtail-worker.mjs [--profile public] <out-dir>`. The configuration in `scripts/build-longtail-worker.mjs` uses placeholder resource names: set your own Worker, D1 database and rate-limit namespace before deploying.

## Built during the hackathon

The repository started on 1 December 2026, and Long Tail was built from 8 December 2026. Its research engines, store, Workers, interface and qualification tooling are all new work.

## Data and licensing

Market data comes from CoinGecko and is subject to the CoinGecko API terms. It is not covered by this repository's license. See `docs/longtail/DATA-RIGHTS.md` and `docs/longtail/METHODOLOGY.md`.

The source code is offered under the MIT License (`LICENSE`). Names, logos and marks are not licensed (`NOTICE`).

This software provides market research only. It does not execute trades, provide exchange or custody services, or give investment advice.
