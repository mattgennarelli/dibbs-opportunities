# DIBBS Opportunities

A faster way to search open US defense supply contracts. The Defense Logistics Agency posts thousands of requests for quotation a day on [DIBBS](https://www.dibbs.bsm.dla.mil/); this collects them into one fast, filterable table for the distributors and manufacturers who bid on them.

**Live: [dibbs-opportunities.vercel.app](https://dibbs-opportunities.vercel.app/)**

## What it does

- Opens on the newest posting day, or shows everything still open
- Typo-tolerant search on item names, prefix search on stock numbers (NSNs)
- Filters by supply class (FSC), set-aside, quantity, days until closing, Fast Award and tech docs, with live counts
- Flags new listings, Fast Award, First Article testing and Lot Testing, and nests test line items under the part they belong to
- Sorts and scrolls through the full result set with cursor pagination
- Never invents values: a blank cell means DIBBS did not have it

## How it works

```mermaid
flowchart LR
    A[GitHub Actions<br/>every 3h] --> B[Playwright ingest<br/>headless Chromium]
    B --> C[(Neon Postgres)]
    C --> D[Next.js API routes<br/>filters, cursor pagination,<br/>fuzzy search, facets]
    D --> E[UI<br/>TanStack Query + Virtual]
```

- **A real browser for ingest.** Replaying the site's ASP.NET pagination over HTTP silently stayed on page 1.
- **Idempotent upserts** keyed on solicitation, NSN and purchase request, so re-running a day is safe.
- **Cursor pagination, not `OFFSET`**, on a composite index per sortable column. At about 10,000 rows deep (table of about 14,000) it measured 5.8ms against 12.8ms for `OFFSET` ([method and plans](docs/engineering-notes.md#keyset-vs-offset-pagination-measured-head-to-head-2026-11-23)).
- **Postgres trigram search** (`pg_trgm`) instead of a separate search service.
- **Every query parameter is validated**; bad input is a 400, not a guess.

More in [docs/design.md](docs/design.md): the reasoning, the data-correctness checks, and what would break first at 100x.

## Run locally

Needs Node 22 and a Postgres database (Neon or local).

```bash
# .env.local: DATABASE_URL (pooled) and DATABASE_URL_DIRECT (direct, for migrations)
npm install
npx playwright install chromium   # one time, for ingest
npm run migrate
npm run ingest                    # rolling 7-day window from DIBBS
npm run dev                       # http://localhost:3000
```

## Tests

```bash
npm run lint && npm run typecheck && npm test
```

The API tests cover cursor pagination (no skipped or repeated rows for any sort), search, filters and input validation. They **delete all rows** in the database you give them, and only accept a local one:

```bash
createdb dibbs_test
npm run build
TEST_DATABASE_URL=postgres://localhost/dibbs_test npm run test:db
```

## Known limitations

- DIBBS sometimes resets the connection partway through a 7-day ingest. Days that fail are retried on the next run, and the page warns when the last run failed.
- Test line items get a supply class derived from a non-stock reference number; the UI hides it.
- No caching layer yet.
- Relevance-sorted search returns at most 200 results.

## License

[MIT](LICENSE)
