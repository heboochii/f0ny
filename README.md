# f0ny

f0ny is an independent consumer detective for the Gather the Feeds Dubai hackathon: an evidence-first service for checking creator posts about products and places. It returns saved receipts without a paid search, and performs live checks only through its server-side API.

## Stack

- React 18, TypeScript, and Vite for the frontend.
- A Cloudflare Worker for the API and static assets.
- A SQLite-backed Durable Object for cached searches and live receipts.
- Vitest for tests.

## Run and deploy

```sh
npm install
npm run dev
npm test
npm run typecheck
npm run build
npx wrangler dev
npx wrangler deploy
```

Set `ORIANE_API_KEY` and, when configured, `OWNER_UNLOCK` with Wrangler secrets. Never put credentials in source files, browser code, fixtures, or command output. Deployment requires an authorized Cloudflare account and token.

Saved cases can be generated from stored raw search results with:

```sh
npx tsx scripts/build-case.ts --q "a product or venue" --slug example
```

The command saves a receipt under `data/cases/` and the returned search payload under `fixtures/raw/`; the build bundles saved receipts into the Worker.

## Credit and access controls

There are no app-level search limits. Repeated normalized successful checks use the cached receipt, and concurrent identical searches share one upstream run. Requests are not retried and each upstream request has a 20-second timeout. Search sizes remain bounded to 24 basic rows plus at most two default/detail rows (about 96 credits per fresh text search).

## Data rules

- Paid Oriane search is server-only and only invoked by `POST /api/check`.
- The frontend never fetches, shares, or searches provider data directly.
- Results are extractive: excerpts must come from returned captions, transcripts, or on-screen text. No generated claims, invented text, or inferred savings are included.
- Incomplete records are excluded and reuploads are deduplicated before a receipt is produced.
- The ledger stores receipt JSON and cache keys; it does not store IP addresses or unlock keys.
- No secrets, owner inputs, or raw search data should be committed unless explicitly reviewed for a saved case.

## Known limitations

- Only videos Oriane has indexed can be checked. Reel links it hasn't indexed are refused, not analysed.
- Codes and prices are quoted as posted and are not verified at checkout.
- Ad labels are read per post. A label is not taken as proof that the searched brand paid.
- Saved-case takeaways are written by hand from the quoted captions. Fresh checks use rule-based extraction only, with no LLM.
- Receipts stored before the takeaway update fall back to takeaways computed in the browser.
- Older live receipts whose query matches a saved example show a link to the updated saved result.
- Beach Canteen: every clip is from the 2026 edition (posted 30 Nov to 11 Dec 2026). No older-edition clips were found among the top older matches. The official event link is kept separate from video evidence.
