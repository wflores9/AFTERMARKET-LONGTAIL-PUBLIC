# Terms of use and privacy notice: draft (DATA-RIGHTS R6)

Status: **draft for founder and legal review. Not in force.** CoinGecko API Terms clause 07.1 requires a binding user agreement and privacy policy before anyone outside AFTERMARKET uses a product built on the API. These texts must be approved and linked from the product before any public deployment.

---

## AFTERMARKET Long Tail: Terms of Use

1. **What this is.** AFTERMARKET Long Tail is a read-only market research tool. It does not execute trades, hold assets, sign transactions or give investment, legal or tax advice. Its outputs are observations and deterministic calculations. They are not ratings, forecasts, signals or executable prices.
2. **Third-party data.** Market data comes from the CoinGecko API, which is the property of Gecko Labs Pte. Ltd. and its licensors ("CoinGecko"). You may use it only through this tool, for your own research. You may not copy, scrape, resell, redistribute or build a dataset from it, and you may not use the tool to reach the CoinGecko API.
3. **No liability of CoinGecko.** CoinGecko is not responsible for this tool, makes no warranty to you and has no liability to you arising from it. AFTERMARKET alone is responsible for the tool and for these terms.
4. **Accuracy and volatility.** Digital-asset markets are volatile and data can be delayed, incomplete, wrong or unavailable. Missing inputs are shown as unavailable and are never estimated. You are solely responsible for decisions you make. AFTERMARKET is solely responsible for its data-accuracy disclosures and volatility warnings.
5. **Acceptable use.** No automated bulk access, circumvention of rate limits, attempts to obtain credentials or other users' data, or interference with the service.
6. **Availability and changes.** The service is provided "as is", may change or stop at any time, and is rate-limited.
7. **Liability.** To the extent the law allows, AFTERMARKET's liability is excluded for indirect or consequential loss and for losses arising from reliance on market data.
8. **Governing law and contact.** *[Founder to complete: entity, jurisdiction, contact address.]*

## AFTERMARKET Long Tail: Privacy Notice

- **Accounts.** None. The public tool needs no sign-in.
- **What the service processes.** Standard request data (IP address, user agent, requested path and time) is processed by Cloudflare to deliver and protect the service, including rate limiting. Search terms and coin or pool identifiers you enter are sent to the CoinGecko API to answer your request.
- **What AFTERMARKET stores.** No personal profile. Market values derived from provider responses are cached for at most 24 hours and are not linked to you. Raw provider responses are not stored; only a fingerprint (hash) of each response is kept, for at most 24 hours. Operational logs are kept by Cloudflare under its retention settings. *[Founder to confirm the log retention period.]*
- **Cookies and tracking.** No advertising or analytics cookies, and no third-party trackers. The page loads no remote fonts or scripts.
- **Sharing.** Requests go to Cloudflare (hosting) and CoinGecko (market data). Nothing is sold.
- **Your rights.** Contact *[founder to complete]* with any access or deletion request. Because no account exists, there is usually nothing linked to you to delete.
- **Standard.** This notice is intended to meet at least the standard of CoinGecko's own Privacy Policy, as clause 07.1 requires.

---

Engineering note: the public build must link both documents from the sidebar footer and the page footer, next to the attribution, and serve them as static pages within the existing Content Security Policy (no inline styles or scripts).
