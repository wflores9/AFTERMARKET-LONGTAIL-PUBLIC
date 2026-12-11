# Consolidated CoinGecko permission request (draft for the founder)

Status: **draft, not sent.** The founder submits it, from the account that holds the API plan, through CoinGecko API support. Engineering never contacts CoinGecko and never names the account holder in this repository.

Terms reviewed: CoinGecko API Terms of Service, version dated 5 September 2025, re-read on 2026-12-10. Clause numbers follow that document. This is an engineering request, not legal advice.

---

**Subject:** Written confirmation of permitted use: AFTERMARKET Long Tail (Long Tail: Analytics, Data & Media hackathon track)

Hello CoinGecko API team,

We are submitting AFTERMARKET Long Tail to the *Long Tail: Analytics, Data & Media with CoinGecko Data* track. It is a read-only research terminal. It does not trade, custody, sign or give advice. It calls the CoinGecko API (onchain new and trending pools, pool OHLCV, coin tickers, coin market charts, tokenized-stock markets) and shows deterministic analytics with "Powered by CoinGecko" linked to coingecko.com/en/api next to every view.

Today the application runs privately. It caches values derived from API responses for at most 24 hours and purges them hourly. Raw API responses are not stored unless the permission in item 4 is granted; only their SHA-256 hashes are kept, within the same 24 hours. Scheduled collection is switched off. Before any public use, we would like written confirmation of the items below, or guidance on the plan or agreement that covers them.

1. **Public display in the competition demo (clauses 04.1.6, 07.1).** Showing analytics computed from fresh API responses, cached for at most 24 hours, to the public and to judges in a live web demo, with attribution, and without exposing raw API responses or any bulk export. Please confirm that this is not "re-distributing or syndicating access to the API".
2. **Derived analytics (clause 06.2, "derive from").** Computing and displaying our own metrics from API responses: turnover, venue deviation in bps, robust z-scores, return statistics, dispersion across tokenized-equity wrappers, survival by pool age.
3. **Storage beyond the 24-hour cache (clauses 06.1.1, 06.2).** May we keep time-stamped derived observations (pool reserves, prices, volumes, venue quotes, tokenized-equity prices) for **60 days**, so history views (survival, dispersion persistence, half-life) can be shown? If not, we will keep the 24-hour refreshed cache.
4. **Hashes and encrypted payloads (clauses 06.1.2, 06.2).** May we keep SHA-256 hashes of API responses, and AES-256-GCM encrypted raw responses, for **14 days**, solely for audit and recomputation? They would never be shown publicly. Only the hash and verification status would be shown.
5. **Public statements (clause 04.1.7.6).** Do the hackathon's "build in public, tag @coingecko_api" invitation and the required submission description count as consent to describe our use of the CoinGecko API in the submission, the repository README, the demo video and social posts about the entry? If not, may we have that consent?
6. **Plan scope (clause 04.1.1).** Our plan is a paid Pro plan. Please confirm that it covers a public, free-to-use competition demo, and say what would be needed for later commercial use of the same product.
7. **Attribution form (clause 04.1.4).** The clause reads "Powered by Coingecko", while the brand attribution guide shows "CoinGecko" and offers "Powered by CoinGecko API". We display **"Powered by CoinGecko"**, linked to coingecko.com/en/api, near every data view, in a legible font of at least size 10. Is this acceptable?

If any item needs an Executed Agreement, please tell us which tier or agreement applies. Until we hear back, the public build will follow the most restrictive reading: derived values cached for at most 24 hours, no raw responses stored or shown, no history views, and attribution everywhere.

Thank you,
AFTERMARKET

---

## Mapping to DATA-RIGHTS.md

| Request item | DATA-RIGHTS requirement | What changes when answered |
|---|---|---|
| 1 | R4, R5 | Public live demo allowed (R5 payload removal stays mandatory) |
| 2 | R2 | Derived analytics confirmed for the live views |
| 3 | R1, R2 | `LT_HISTORY_RETENTION_APPROVED=yes` becomes permissible |
| 4 | R3 | 14-day encrypted payload retention becomes permissible |
| 5 | R7 | Submission text, README, video and social draft can name CoinGecko beyond the attribution |
| 6 | R9 | Plan scope recorded in the release record |
| 7 | R8 | Attribution string confirmed |

R6 (user terms and privacy) and R10 (sanitized publication) are founder actions and need nothing from CoinGecko.
