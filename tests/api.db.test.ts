// API tests against a real Postgres: cursor pagination, search, filters and input
// validation, driven over HTTP through the built app.
//
// Run:
//   npm run build
//   TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/dibbs_test npm run test:db
//
// The database is wiped. Only a local host is accepted.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import postgres from "postgres";

const DB_URL = process.env.TEST_DATABASE_URL ?? "";
if (!DB_URL) throw new Error("Set TEST_DATABASE_URL to a local, throwaway Postgres database");
if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(DB_URL).hostname)) {
  throw new Error("TEST_DATABASE_URL must point at a local database: these tests delete all rows");
}

const sql = postgres(DB_URL, { onnotice: () => {} });
let server: ChildProcess;
let base = "";

// ---------------------------------------------------------------------------
// Seed data
// ---------------------------------------------------------------------------

// The open_solicitations view uses the US Eastern date, so the seed does too.
function easternDate(offsetDays: number): string {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
  const d = new Date(`${today}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

interface Seed {
  sol: string;
  nsnDigits: string | null;
  nomenclature: string;
  quantity: number | null;
  issued: string | null;
  returnBy: string;
  badges: string[];
  techDocs: string | null;
  sourceDate: string;
  status: string;
}

const NAMES = ["GASKET", "BEARING,BALL", "BOLT,MACHINE", "VALVE ASSEMBLY", "SEAL,PLAIN", "BRACKET,MOUNTING"];
const BADGES = [[], ["fastAward"], ["hubZone"], ["wosb"], ["fastAward", "sdvosb"], ["unrestricted"]];
const FSCS = ["5330", "3110", "5305", "4820"];

// Deliberately full of ties and NULLs: that is where keyset pagination breaks.
const seeds: Seed[] = Array.from({ length: 120 }, (_, i) => ({
  sol: `SPE000-27-Q-${String(i).padStart(4, "0")}`,
  nsnDigits: i % 11 === 10 ? null : `${FSCS[i % 4]}${String(1000000 + (i % 37)).padStart(9, "0")}`,
  nomenclature: NAMES[i % NAMES.length],
  quantity: i % 7 === 0 ? null : (i % 5) * 10,
  issued: i % 9 === 0 ? null : easternDate(-(i % 4)),
  returnBy: easternDate(1 + (i % 6)),
  badges: BADGES[i % BADGES.length],
  techDocs: i % 3 === 0 ? "present" : "none",
  sourceDate: easternDate(-(i % 9)),
  status: "Open",
}));

// Sub-lines: non-NSN rows sharing a solicitation with a real-NSN parent.
const sublines: Seed[] = [3, 17, 58, 91].map((i, n) => ({
  ...seeds[i],
  nsnDigits: null,
  nomenclature: n % 2 === 0 ? "GOVERNMENT FIRST ARTIC" : "PRODUCTION LOT TESTING",
}));

// Never visible: past its return date, or not open.
const hidden: Seed[] = [
  { ...seeds[0], sol: "SPE000-27-Q-9001", returnBy: easternDate(-1) },
  { ...seeds[0], sol: "SPE000-27-Q-9002", status: "Removed" },
];

async function insert(s: Seed) {
  const raw = s.sol.replaceAll("-", "");
  const ref = s.nsnDigits ?? `0001S${raw.slice(-4)}${s.nomenclature.slice(0, 4)}`;
  await sql`
    INSERT INTO solicitations (
      nsn, nsn_raw, nsn_digits, nomenclature, technical_documents, solicitation_number,
      solicitation_number_raw, status, quantity, issued_date, return_by_date, badges,
      package_view_url, source_date, fetched_at, fsc, first_seen_at
    ) VALUES (
      ${ref}, ${ref}, ${s.nsnDigits}, ${s.nomenclature}, ${s.techDocs}, ${s.sol},
      ${raw}, ${s.status}, ${s.quantity}, ${s.issued}, ${s.returnBy}, ${s.badges},
      'https://example.test/pkg', ${s.sourceDate}, now(), ${s.nsnDigits?.slice(0, 4) ?? null},
      now() - interval '3 days'
    )`;
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

before(async () => {
  const env = { ...process.env, DATABASE_URL: DB_URL, DATABASE_URL_DIRECT: DB_URL };
  execFileSync(process.execPath, ["--experimental-strip-types", "scripts/migrate.ts"], { env, stdio: "pipe" });
  await sql`TRUNCATE solicitations, ingest_runs RESTART IDENTITY`;
  for (const s of [...seeds, ...sublines, ...hidden]) await insert(s);

  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(port)], {
    env,
    stdio: "ignore",
  });
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${base}/api/ingest-status`)).ok) return;
    } catch {
      /* not listening yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("next start did not come up (did you run npm run build?)");
});

after(async () => {
  server?.kill();
  await sql.end();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface Row {
  solicitationNumber: string;
  nsnDigits: string | null;
  nomenclature: string;
  quantity: number | null;
  issuedDate: string | null;
  returnByDate: string;
  fsc: string | null;
  isSubline: boolean;
  hasFirstArticleSibling: boolean;
  hasLotTestingSibling: boolean;
}
interface Page {
  rows: Row[];
  nextCursor: string | null;
  total: number;
  capped?: boolean;
}

async function get(params: Record<string, string | string[]>, path = "/api/solicitations") {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) for (const one of [v].flat()) qs.append(k, one);
  const res = await fetch(`${base}${path}?${qs}`);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

/** Follow nextCursor to the end, returning every page. */
async function walk(params: Record<string, string | string[]>): Promise<Page[]> {
  const pages: Page[] = [];
  let cursor: string | null = null;
  do {
    const { status, body } = await get(cursor ? { ...params, cursor } : params);
    assert.equal(status, 200, JSON.stringify(body));
    pages.push(body);
    cursor = body.nextCursor;
    assert.ok(pages.length < 500, "cursor never terminated");
  } while (cursor);
  return pages;
}

const parents = (pages: Page[]) => pages.flatMap((p) => p.rows.filter((r) => !r.isSubline));
const solicitations = (rows: Row[]) => rows.map((r) => r.solicitationNumber);
const sorted = (values: string[]) => [...values].sort();
/** Every seeded parent row matching a predicate, as the expected result set. */
const expected = (keep: (s: Seed) => boolean = () => true) => sorted(seeds.filter(keep).map((s) => s.sol));
const all = { posted: "all", limit: "100" };
const matching = async (params: Record<string, string | string[]>) =>
  sorted(solicitations(parents(await walk({ ...all, ...params }))));

// ---------------------------------------------------------------------------
// Cursor pagination
// ---------------------------------------------------------------------------

describe("cursor pagination", () => {
  const columns = {
    deadline: "return_by_date",
    quantity: "quantity",
    issued: "issued_date",
    fsc: "fsc",
    nsn: "nsn_digits",
  } as const;

  for (const [sort, column] of Object.entries(columns)) {
    for (const dir of ["asc", "desc"] as const) {
      test(`sort=${sort} dir=${dir}: no skipped or repeated rows, in database order`, async () => {
        const truth = await sql<{ solicitation_number: string }[]>`
          SELECT solicitation_number FROM open_solicitations o
          WHERE NOT (nsn_digits IS NULL AND EXISTS (
            SELECT 1 FROM open_solicitations x
            WHERE x.solicitation_number_raw = o.solicitation_number_raw AND x.nsn_digits IS NOT NULL))
          ORDER BY ${sql.unsafe(`${column} ${dir} NULLS LAST, id ${dir}`)}`;
        // 7 does not divide the group sizes, so pages end inside ties and NULL runs.
        const pages = await walk({ sort, dir, posted: "all", limit: "7" });
        const got = solicitations(parents(pages));
        assert.equal(new Set(got).size, got.length, "repeated row");
        assert.deepEqual(got, truth.map((r) => r.solicitation_number));
        assert.equal(pages[0].total, seeds.length);
      });
    }
  }

  test("page size 1 still visits every row once", async () => {
    const got = solicitations(parents(await walk({ sort: "quantity", dir: "desc", posted: "all", limit: "1" })));
    assert.deepEqual(sorted(got), expected());
  });

  test("a row inserted ahead of the cursor does not shift later pages", async () => {
    const first = (await get({ sort: "quantity", dir: "asc", posted: "all", limit: "10" })).body as Page;
    const early: Seed = { ...seeds[1], sol: "SPE000-27-Q-8000", quantity: -1 };
    await insert(early);
    try {
      const rest = await walk({ sort: "quantity", dir: "asc", posted: "all", limit: "10", cursor: first.nextCursor! });
      const got = solicitations(parents([first, ...rest]));
      assert.equal(new Set(got).size, got.length, "OFFSET would have repeated a row here");
      assert.deepEqual(sorted(got), expected());
    } finally {
      await sql`DELETE FROM solicitations WHERE solicitation_number = ${early.sol}`;
    }
  });

  test("relevance search pages without skips or repeats", async () => {
    const pages = await walk({ q: "gasket", sort: "relevance", posted: "all", limit: "3" });
    const got = solicitations(parents(pages));
    assert.equal(new Set(got).size, got.length);
    assert.deepEqual(sorted(got), expected((s) => s.nomenclature === "GASKET"));
  });

  test("sub-lines arrive on the same page as their parent", async () => {
    const pages = await walk({ posted: "all", limit: "3" });
    let seen = 0;
    for (const page of pages) {
      const onPage = new Set(solicitations(page.rows.filter((r) => !r.isSubline)));
      for (const row of page.rows.filter((r) => r.isSubline)) {
        assert.ok(onPage.has(row.solicitationNumber), `${row.solicitationNumber} split from its parent`);
        seen++;
      }
    }
    assert.equal(seen, sublines.length);
  });
});

// ---------------------------------------------------------------------------
// Search and filters
// ---------------------------------------------------------------------------

describe("search and filters", () => {
  test("closed and removed solicitations never appear", async () => {
    assert.deepEqual(await matching({}), expected());
  });

  test("text search tolerates a typo", async () => {
    assert.deepEqual(await matching({ q: "gaskit" }), expected((s) => s.nomenclature === "GASKET"));
  });

  test("an NSN-looking query is a prefix match, dashes ignored", async () => {
    const got = await matching({ q: "5330-00" });
    assert.ok(got.length > 0);
    assert.deepEqual(got, expected((s) => s.nsnDigits?.startsWith("533000") ?? false));
  });

  test("search text is data, not SQL", async () => {
    for (const q of ["'; DROP TABLE solicitations; --", "%", "_", "\\"]) {
      assert.equal((await get({ ...all, q })).status, 200);
    }
    assert.deepEqual(await matching({}), expected());
  });

  test("fsc accepts several values", async () => {
    assert.deepEqual(
      await matching({ fsc: ["5330", "3110"] }),
      expected((s) => ["5330", "3110"].includes(s.nsnDigits?.slice(0, 4) ?? "")),
    );
  });

  test("setAside matches any selected value", async () => {
    assert.deepEqual(
      await matching({ setAside: ["hubZone", "wosb"] }),
      expected((s) => s.badges.includes("hubZone") || s.badges.includes("wosb")),
    );
  });

  test("boolean, quantity and deadline filters combine with AND", async () => {
    assert.deepEqual(
      await matching({ fastAward: "true", techDocs: "true" }),
      expected((s) => s.badges.includes("fastAward") && s.techDocs === "present"),
    );
    assert.deepEqual(await matching({ minQty: "30" }), expected((s) => (s.quantity ?? -1) >= 30));
    assert.deepEqual(await matching({ closingWithinDays: "2" }), expected((s) => s.returnBy <= easternDate(2)));
  });

  test("posted is relative to the newest posting date", async () => {
    for (const [posted, days] of [["latest", 0], ["3d", 2], ["7d", 6]] as const) {
      assert.deepEqual(await matching({ posted }), expected((s) => s.sourceDate >= easternDate(-days)), posted);
    }
  });

  test("firstArticle only and exclude split the set in two", async () => {
    const only = await matching({ firstArticle: "only" });
    const exclude = await matching({ firstArticle: "exclude" });
    assert.deepEqual(only, sorted(sublines.filter((s) => s.nomenclature.includes("FIRST ART")).map((s) => s.sol)));
    assert.deepEqual(sorted([...only, ...exclude]), expected());
  });

  test("facet counts ignore their own filter but honor the others", async () => {
    const { body } = await get({ posted: "all", fsc: "5330", fastAward: "true" }, "/api/facets");
    const fast = seeds.filter((s) => s.badges.includes("fastAward"));
    for (const f of body.facets as { fsc: string; count: number }[]) {
      assert.equal(f.count, fast.filter((s) => s.nsnDigits?.startsWith(f.fsc)).length, f.fsc);
    }
    for (const f of body.setAside as { value: string; count: number }[]) {
      const want = fast.filter((s) => s.nsnDigits?.startsWith("5330") && s.badges.includes(f.value)).length;
      assert.equal(f.count, want, f.value);
    }
  });
});

// ---------------------------------------------------------------------------
// Validation: bad input is a 400, never a 500 or a silently different query
// ---------------------------------------------------------------------------

describe("validation", () => {
  const bad: Record<string, Record<string, string>> = {
    "unknown sort": { sort: "price" },
    "unknown direction": { dir: "sideways" },
    "unknown posted": { posted: "yesterday" },
    "unknown firstArticle": { firstArticle: "maybe" },
    "unknown setAside": { setAside: "vip" },
    "fsc not 4 digits": { fsc: "53" },
    "loose boolean": { fastAward: "1" },
    "negative minQty": { minQty: "-1" },
    "fractional minQty": { minQty: "1.5" },
    "minQty beyond int": { minQty: "99999999999" },
    "closingWithinDays beyond a date": { closingWithinDays: "2147483647" },
    "limit zero": { limit: "0" },
    "limit too large": { limit: "101" },
    "relevance without q": { sort: "relevance" },
    "search text too long": { q: "a".repeat(201) },
    "NUL in search text": { q: "a\u0000b" },
  };
  for (const [name, params] of Object.entries(bad)) {
    test(`${name} is rejected by both routes`, async () => {
      assert.equal((await get(params)).status, 400, "/api/solicitations");
      // Facets ignores sort, cursor and limit, but validates them with the same schema.
      assert.equal((await get(params, "/api/facets")).status, 400, "/api/facets");
    });
  }

  const forge = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const browse = { type: "browse", sortKey: "quantity", dir: "asc", v: 10, id: 1 };
  const badCursors: Record<string, [Record<string, string>, string]> = {
    "not base64 JSON": [{}, "garbage"],
    "from another sort": [{ sort: "deadline" }, forge(browse)],
    "from the other direction": [{ sort: "quantity", dir: "desc" }, forge(browse)],
    "wrong value type": [{ sort: "quantity" }, forge({ ...browse, v: "abc" })],
    "quantity beyond int": [{ sort: "quantity" }, forge({ ...browse, v: 1e12 })],
    "impossible date": [{ sort: "issued" }, forge({ ...browse, sortKey: "issued", v: "2026-13-45" })],
    "fractional id": [{ sort: "quantity" }, forge({ ...browse, id: 1.5 })],
    "prototype key as sort": [{}, forge({ ...browse, sortKey: "toString" })],
    "null deadline": [{}, forge({ ...browse, sortKey: "deadline", v: null })],
    "negative offset": [{ q: "gasket", sort: "relevance" }, forge({ type: "search", offset: -5 })],
    "fractional offset": [{ q: "gasket", sort: "relevance" }, forge({ type: "search", offset: 1.5 })],
  };
  for (const [name, [params, cursor]] of Object.entries(badCursors)) {
    test(`cursor ${name} is rejected`, async () => {
      assert.equal((await get({ ...params, cursor })).status, 400);
    });
  }
});
