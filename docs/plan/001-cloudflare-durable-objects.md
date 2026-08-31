# Cloudflare Durable Objects support for Pongo and Dumbo

## Context

Pongo (MongoDB-like API) and Dumbo (storage abstraction) already support SQLite through two drivers: `SQLite:sqlite3` (node-sqlite3) and `SQLite:d1` (Cloudflare D1 binding). This plan adds a third SQLite driver: `SQLite:durable-objects`, backed by a Durable Object's `ctx.storage.sql` (SqlStorage). The D1 driver is the template — same shape: binding object instead of connection string, ambient client, singleton pool, no SQL transactions.

Hard requirements from the user:
1. **Copy-first workflow**: the work starts by copying the d1 files verbatim (committed as a baseline), then refactors the copies in later tasks.
2. **Tests copied as-is and adapted**: D1 specs are duplicated for DO; scenarios and assertions stay. Adaptation policy (accepted interpretation): setup blocks, symbol renames, driver-owned literals (mode strings, error names/messages), and error-message *fixtures* change to the DO engine's real shapes; test blocks whose input messages are D1-platform-specific and cannot occur on DO (`D1_TYPE_ERROR` etc.) are dropped, not rewritten.
3. **No `transactionSync`** (user correction of the earlier "no transaction lock"): the driver never calls `storage.transactionSync()` or `storage.transaction()`. Transactions mirror D1: default `begin()` throws; opt-in mode makes begin/commit/rollback no-ops. No locking. (Experiment confirms workerd rejects explicit `BEGIN` in `sql.exec` anyway.)
4. Work happens on the user's existing fork `kaluzaaa/Pongo`, on a new snake_case branch, one commit per task, finished with a **draft PR inside the fork** (base `kaluzaaa:main`), written in English in Oskar's PR style (short matter-of-fact prose paragraphs, no headers), presenting this as a Claude Fable orchestration experiment implementing Cloudflare Durable Objects support.

## Decisions (confirmed with the user)

| Decision | Choice |
|---|---|
| Transactions | D1-style: default `begin()` throws `DurableObjectsTransactionNotSupportedError`; opt-in `mode: 'non_atomic'` = no-op begin/commit/rollback. Never uses `storage.transactionSync()`/`storage.transaction()` |
| Driver name | `SQLite:durable-objects`, directory `durableObjects` |
| Export | existing `./cloudflare` sub-export of both packages (next to d1); zero `package.json`/tsdown changes |
| Test harness | Node + plain programmatic Miniflare + RPC facade (NO `@cloudflare/vitest-pool-workers`) — proven by experiment |
| PR | draft, inside fork `kaluzaaa/Pongo`, branch snake_case, English, Oskar-style prose |

## Experiment evidence (run before planning; script in session scratchpad `do-experiment/experiment.mjs`)

From Node, with plain miniflare 4 (already a root devDep: `^4.20260124.0`), config `durableObjects: { TEST_DO: { className: 'TestSqlDurableObject', useSQLite: true } }`, `compatibilityDate: '2025-04-01'`, inline `script`:

- `mf.getDurableObjectNamespace()` → `ns.get(ns.idFromName())` → RPC calls on the stub work.
- Raw `ctx.storage.sql` cannot cross RPC (confirmed). An `RpcTarget` facade wrapping SqlStorage works: from Node `await facade.exec(sql, params)` runs real DO SQLite and returns `{ rows, columnNames, rowsRead, rowsWritten }`.
- `RETURNING`, `SELECT changes()`, `last_insert_rowid()` work. Errors are plain `Error` without `code`, SQLite code as message **suffix**:
  - `UNIQUE constraint failed: users.name: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)`
  - `NOT NULL constraint failed: users.name: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_NOTNULL)`
  - `CHECK constraint failed: age >= 0: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_CHECK)`
  - `FOREIGN KEY constraint failed: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_FOREIGNKEY)`
  - syntax: `near "SELECTT": syntax error at offset 0: SQLITE_ERROR`
  - explicit `BEGIN`: rejected, workerd points at `transactionSync()`/`transaction()` (which we do not use).

## Key design points

1. **Binding handle: `sql`, not `storage`.** Driver options take `sql` typed as a minimal structural interface; production passes `ctx.storage.sql` (real `SqlStorage` is structurally assignable), tests pass the async RPC facade adapter:
   ```ts
   export type DurableObjectsSqlStorageLike = {
     exec<T extends DurableObjectsSqlRow = DurableObjectsSqlRow>(
       query: string, ...bindings: unknown[]
     ): DurableObjectsSqlCursorLike<T> | Promise<DurableObjectsSqlCursorLike<T>>;
   };
   ```
   The client always `await`s `exec` results — a harmless microtask on the real sync cursor, real RPC in tests. One code path for both.
2. **rowCount/changes**: mirror the sqlite3 driver — `rowCount = rows.length` when SQL has `\bRETURNING\b`, else a follow-up `SELECT changes() AS changes`. Duplicate the tiny `hasReturningClause` helper (bundle boundary forbids importing from `sqlite3/`). Race note (Codex finding, accepted with rationale): in production both execs run in the same synchronous DO task — no interleaving is possible; the async two-call window exists only through the test facade, and specs are sequential. Contingency if flaky: add a single-RPC `execWithChanges` to the test facade.
3. **batchQuery/batchCommand**: sequential loops (SqlStorage has no `batch()`), like sqlite3Client's, incl. `BatchCommandNoChangesError(statementIndex)`. **Not atomic** — unlike D1's platform `batch()`, a mid-batch failure leaves earlier writes in place; document this partial-write semantic in a comment. Watch item: if the copied `batchCommand.int.spec.ts` asserts rollback-on-failure, surface it to the user before changing any assertion.
4. **Transaction**: `DurableObjectsTransactionMode = 'non_atomic' | 'strict'`; `begin()` throws `DurableObjectsTransactionNotSupportedError` unless `mode === 'non_atomic'` (the throw is the first statement — "always no-op" later = delete one line); nesting counter verbatim from d1; `withSession` call replaced by `activeClient = client`; `execute.connect` keeps the exact `'Transaction has not been started. Call begin() first.'` message (copied spec depends on it). No sessions anywhere (drop `withSession`, `d1Session`, `withD1Session`).
5. **Error mapper**: extract the engine-agnostic helpers (`mapConstraintError`, `mapEmbeddedSqliteCode`) from `d1/errors/errorMapper.ts` into `storage/sqlite/core/errors` (DRY — Codex finding; the cloudflare bundle already admits `sqlite/core`), refactor `mapD1Error` to use them (d1 specs guard the refactor), and build `mapDurableObjectsError` on the same helpers: DumboError passthrough + constraint-keyword mapping + `SQLITE_([A-Z]+)` suffix extraction + embedded-code switch + `DumboError(500)` fallback. No D1-prefix or platform-transient branches.
6. **Pongo star-export conflict (verified in code)**: `pongo/.../d1/index.ts:88` exports `pongoDriver` alias; `cloudflare.ts` star-exports it and `src/e2e/bundleBoundaries.bundle.spec.ts:237` + `loadPongoClient` rely on it. The DO module must NOT export a `pongoDriver` alias (ambiguous star exports vanish silently) — it exports only `durableObjectsPongoDriver as durableObjectsDriver` + `useDurableObjectsPongoDriver`; `loadPongoClient` (`pongo/src/index.ts:13`, union `'pg' | 'sqlite3' | 'd1'`) gets a `'durable-objects'` branch returning `module.durableObjectsDriver`.
7. **`canHandle`**: `options.driverType === DurableObjectsDriverType && 'sql' in options`. No connection-string prefix (D1 precedent — binding only).
8. **Test harness** (`dumbo/src/storage/sqlite/durableObjects/testing/index.ts`, NOT exported from `durableObjects/index.ts` — imports `miniflare`, must stay out of the shipped graph): inline worker script (DO class + `SqlFacade extends RpcTarget` returning materialized `{rows, columnNames, rowsRead, rowsWritten}`), Node-side `sqlStorageFromRpcFacade` adapter (cursor-like: `toArray`/`raw` + counters), and `miniflareWithDurableObjectSql()` returning `{ mf, sql }` so copied specs swap only their setup lines:
   ```ts
   beforeEach(async () => { ({ mf, sql } = await miniflareWithDurableObjectSql()); });
   afterEach(() => mf.dispose());
   // d1Pool({ database })  →  durableObjectsPool({ sql })
   ```
   Pongo gets a small per-package duplicate (`pongo/src/e2e/sqlite/durableObjects/durableObjectsTestSetup.ts`) — pongo resolves dumbo through built dist, which must not ship the testing module.

## Git workflow

- `origin` = upstream `event-driven-io/Pongo`; add remote `fork` = `kaluzaaa/Pongo` (fork exists, behind upstream — last push July).
- Local `main` has one unpushed commit (`88c1726 docs: add CLAUDE.md`). Sync: push local `main` → `fork/main` first, so the PR diff shows only this work.
- Branch: `cloudflare_durable_objects` (convention: `schema_features`, `task_processor_improvements`, …). One commit per task: `Txx: <what changed>`.
- Draft PR: `gh pr create -R kaluzaaa/Pongo --draft --base main`, English, Oskar style (2–5 short prose paragraphs: what + why, no headers/bullets), describing the change and noting it is a Claude Fable orchestration experiment.

## Task list

Task granularity note: T03–T05 are larger than usual because every intermediate commit must compile — the copied files cross-import, so a rename in one file breaks its siblings and their specs (Codex finding). Within each task the loop is scenario-first: adapt the specs (red), then implement to green.

Per task, after its done criterion is met: `codex exec review --uncommitted` (CLAUDE.md brief), fix or reject each defect with rationale, re-run until clean, add the review summary to the plan file, commit `Txx: …`, TaskUpdate → completed, tick the task in `docs/plan/001-cloudflare-durable-objects.md` (tick lands with the next commit; the last tick gets its own tiny commit before the push).

- **T01 — Setup**: add `fork` remote, push `main` → `fork/main`, create branch `cloudflare_durable_objects`; save this plan as `docs/plan/001-cloudflare-durable-objects.md` (Codex plan review already done — this revision incorporates its findings); commit, push. Done: branch on fork, plan committed.
- **T02 — Copy baseline**: `cd src && npm install` (no node_modules yet). Then from the **repo root** (paths are root-relative — Codex finding):
  ```
  cp -R src/packages/dumbo/src/storage/sqlite/d1   src/packages/dumbo/src/storage/sqlite/durableObjects
  cp -R src/packages/pongo/src/storage/sqlite/d1   src/packages/pongo/src/storage/sqlite/durableObjects
  cp -R src/packages/pongo/src/e2e/sqlite/d1       src/packages/pongo/src/e2e/sqlite/durableObjects
  ```
  Copies compile (identical relative import depth) and their specs run as D1 duplicates. Record the baseline (`cd src && npm run build && npm run test:sqlite`), especially the `connection.int.generic.spec.ts` transaction tests (watch item a). Commit pure copies. Done: build green, baseline recorded.
- **T03 — Shared SQLite error helpers + DO error mapper**: extract `mapConstraintError`/`mapEmbeddedSqliteCode` into `storage/sqlite/core/errors`, refactor `mapD1Error` onto them (d1 unit+int specs stay green — the guard); rewrite copied `durableObjects/errors/errorMapper.ts` → `mapDurableObjectsError` (design pt 5); adapt copied `errors/errorMapper.unit.spec.ts` (fixtures → workerd shapes; drop D1-platform blocks per adaptation policy); update the two sibling copies (`connections/d1Connection.ts` copy, `execute/d1SqlExecutor.ts` copy) to import the new mapper name so the tree compiles. Done: `npx vitest run durableObjects "errorMapper.unit"` + d1 error specs green, build green.
- **T04 — Dumbo DO driver + harness + specs** (one task; red→green inside): build `testing/index.ts` harness (design pt 8); adapt the six copied specs + `d1Errors.unit.spec.ts` → `durableObjectsErrors.unit.spec.ts` per copy map (red); rewrite driver sources: `d1Client.ts` → `durableObjectsClient.ts` (design pts 1–3), `d1Connection.ts` → `durableObjectsConnection.ts` (`DurableObjectsDriverType = 'SQLite:durable-objects'`, ambient connection, no session helpers), `d1Transaction.ts` → `durableObjectsTransaction.ts` (design pt 4), `d1SqlExecutor.ts` → `durableObjectsSqlExecutor.ts`, `d1ConnectionPool.ts` → `durableObjectsConnectionPool.ts` (singleton; error `'Durable Objects SQL storage or connection is required'`), `index.ts` (driver object: `sqliteFormatter`, `DefaultSQLiteMigratorOptions`, `sqliteMetadata`, `createPool`, `canHandle` pt 7, self-registering `useDurableObjectsDumboDriver()`; import pool type from `./pool`, not the d1-style entry self-reference); add `export * from './storage/sqlite/durableObjects';` to `dumbo/src/cloudflare.ts`. Done: `cd src && npm run build && npm run lint && npm run test:unit:sqlite && npm run test:int:sqlite` green.
- **T05 — Pongo DO driver + specs** (one task, same red→green): adapt copied `pongo/.../durableObjects/index.ts` (options `sql?`/`transactionOptions?`, `databaseFactory` mirrors d1's incl. ambient branch, `PongoError('Durable Objects SQL storage or connection is required')`, exports per design pt 6); star-export in `pongo/src/cloudflare.ts`; register `'SQLite:durable-objects'` + `loadPongoClient` branch in `pongo/src/index.ts`; extend `pongoDriverResolution.spec.ts` (3 cases; runs via `npx vitest run pongoDriverResolution` — no suffix, standard scripts skip it); add `durableObjectsTestSetup.ts` harness duplicate; adapt all copied pongo specs per copy map. Done: `npm run build` + `npm run test:int:sqlite && npm run test:e2e:sqlite` + resolution spec green.
- **T06 — Guards**: `src/e2e/bundleBoundaries.bundle.spec.ts` — extend both cloudflare regexes to `(?:core|d1|durableObjects)`, add `durableObjectsDriver`/`durableObjectsDumboDriver` to the type-compat consumers (~lines 237, 286). Done: `npm run build && npm run test:bundles` green.
- **T07 — Full green**: `cd src && npm run build && npm run lint && npm run test` + `npm run test:bundles` + `npx vitest run pongoDriverResolution`. Done: all green.
- **T08 — Draft PR**: tick T07/T08 in the plan (final tiny commit), push branch to fork, open draft PR per Git workflow. Done: PR URL reported.

Delegation (per CLAUDE.md): T03–T04 (logic) → Opus subagents; T05 spec adaptation and T06 (mechanical) → Sonnet; dumbo and pongo lanes have disjoint files but T05 depends on T04's built dumbo — run sequentially. Orchestrator commits.

## Test copy map (scenarios/assertions verbatim; all specs also get setup swap + symbol renames)

| D1 spec | DO copy | Additional adaptation |
|---|---|---|
| dumbo `connections/connection.int.spec.ts` | same name | `mode: 'session_based'` → `'non_atomic'` |
| dumbo `connections/connection.int.generic.spec.ts` | same name | driverType string, `D1DumboOptions` → `DurableObjectsDumboOptions`, `database` → `sql`; add `mode: 'non_atomic'` at the three `withTransaction()` call sites that pass no mode (lines ~172/201/254 in the original — Codex finding; reconcile with T02 baseline) |
| dumbo `transactions/transactions.int.spec.ts` | same name | error name → `DurableObjectsTransactionNotSupportedError`; mode literals; `strict` still throws |
| dumbo `execute/batchCommand.int.spec.ts` | same name | mode literal if present; watch item (c) atomicity assertions |
| dumbo `execute/errorMapper.int.spec.ts` | same name | mode literal (line ~215); verify `PRAGMA foreign_keys = ON` acceptance in DO (watch item b) |
| dumbo `formatter/sqlFormatter.int.spec.ts` | same name (+ empty `formatter/index.ts` stays) | `dumbo({ driver, sql })` |
| dumbo `errors/errorMapper.unit.spec.ts` | same name | fixtures → workerd shapes; drop D1-platform blocks (adaptation policy) |
| dumbo `d1Errors.unit.spec.ts` | `durableObjectsErrors.unit.spec.ts` | pool error message; drop fake `withSession` client; `'Call begin() first.'` verbatim |
| pongo `e2e/.../d1.e2e.spec.ts` | `durableObjects.e2e.spec.ts` | `d1Driver` → `durableObjectsDriver`, `database` → `sql`, mode literal (line ~66) |
| pongo `d1.optimistic-concurrency.e2e.spec.ts` | `durableObjects.optimistic-concurrency.e2e.spec.ts` | mode literal (line ~56); `matchedCountOnConflict = 0` stays |
| pongo `d1.connections.int.spec.ts` | `durableObjects.connections.int.spec.ts` | `d1Pool` → `durableObjectsPool`, mode literal (line ~48) |
| pongo `storage/.../versioningCache.int.spec.ts` | same name | harness via `durableObjectsTestSetup` |
| pongo `driver.unit.spec.ts`, `driver.type.spec.ts` | same names | driverType literals; type spec: `D1Database` → `SqlStorage` |

## Verification

- Green = `cd src && npm run build && npm run lint && npm run test` (+ `test:bundles`, `pongoDriverResolution`). No new npm scripts/vitest config: DO spec paths contain `sqlite`, so existing `test:*:sqlite` filters cover them in the Node projects.
- Watch items: (a) D1 baseline of `connection.int.generic.spec.ts` transaction tests (they pass no mode — record what D1 does before assuming); (b) `PRAGMA foreign_keys` in DO SQLite; (c) `batchCommand.int.spec.ts` atomicity assertions — if any assert rollback-on-failure, stop and surface to the user (assertions must not change); (d) boolean bindings — if workerd rejects them, add a one-line boolean→number map in the client (not preemptively); (e) RPC facade stub longevity in `beforeAll` suites — contingency: fetch facade per `exec` inside the adapter.
- Codex plan review: done (10 findings; all incorporated above except two accepted-with-rationale: the two-exec `changes()` design — production-safe, see design pt 2 — and dropping D1-platform-only unit-spec blocks — covered by the adaptation policy in Context pt 2).
- Final: draft PR on `kaluzaaa/Pongo`, all checks green locally.

## Progress

- [x] T01 — Setup: fork remote, `main` synced to fork, branch `cloudflare_durable_objects`, plan committed.
- [x] T02 — Copy baseline: 28 files copied verbatim; build green. Baseline: copied specs duplicate D1 results exactly, incl. 4 pre-existing failures in `connection.int.generic.spec.ts` (3x `D1TransactionNotSupportedError` at no-mode `withTransaction()` sites, 1x miniflare proxy pretty-print artifact) and 2 flaky sqlite3 file-db tests under parallel run (green in isolation). Codex review skipped: verbatim copies, no logic.
- [x] T03 — Shared SQLite error helpers + DO error mapper: `mapConstraintError`/`mapSqliteErrorCode`/`isSqliteConstraintMessage`/`extractEmbeddedSqliteCode` extracted to `sqlite/core/errors` (single source of truth), `mapD1Error` refactored onto them (behavior and branch order unchanged, −128 duplicated lines), `mapDurableObjectsError` built on them (no D1 branches), unit spec adapted (42 tests; D1-platform-only blocks dropped per adaptation policy). All targets green (DO 42, d1 56, core 74, d1 int 8; build + eslint clean). Codex review: "The shared SQLite mapping refactor preserves existing behavior, and the Durable Objects mapper matches the documented workerd error shapes. No actionable regressions were found." Note: the installed codex CLI accepts no custom brief with `--uncommitted` and no `--ephemeral`/`-o` — default review instructions used.
- [x] T04 — Dumbo DO driver + harness + specs: full driver rewrite (client on `DurableObjectsSqlStorageLike` with await-tolerant exec; rowCount via RETURNING/`SELECT changes()`; sequential batches, run-all-then-assert; transactions `non_atomic`/`strict`, no transactionSync; singleton pool; self-registering driver; `./cloudflare` export). Miniflare+RpcTarget test harness in `testing/` (not shipped). 6 specs adapted + `durableObjectsErrors.unit.spec.ts`. Results: DO 104/105 (1 red by user decision: 'returns the new connection each time' asserts non-singleton pool semantics — impossible for the singleton DO/d1 pool; d1 original is also red on main), d1 byte-identical to baseline (115/4). Codex review: 3 findings — fixed boolean bindings (DO SqlStorage rejects booleans; via RPC facade they were silently stringified) and command+changes() serialization via per-client promise queue (probe: concurrent rowCounts `0 0` → `2 0`); rejected the nested-transaction finding (verbatim d1 parity, upstream concern). SqlStorage assignability fixed via `DurableObjectsSqlValue` mirroring `SqlStorageValue`.
- [x] T05 — Pongo DO driver + specs: driver on `sql`/`DurableObjectsSqlStorageLike` (exports only `durableObjectsDriver` — no `pongoDriver` alias, avoiding the star-export conflict), registry + dedicated `loadPongoClient('durable-objects')` branch, resolution spec 12/12, harness duplicate, all 6 copied pongo specs adapted (per-file test counts identical to d1 twins — no scenario lost). Results: 250/251 under the durableObjects filter (1 known dumbo red), pongo d1 unchanged. Codex review: 1 finding — pool-only init (`pongoClient({ driver, pool })` without `sql`) throws early; REJECTED as verbatim d1-template parity (d1 has the identical early-throw before `options.pool ?? d1Pool(...)`); upstream concern, noted for the PR.
- [x] T06 — Guards: cloudflare source allowlists extended with `durableObjects` (dumbo excludes the `testing/` subtree via negative lookahead), `miniflare` added to both packages' forbidden external imports for the cloudflare bundles, type-compat consumers extended with `durableObjectsDriver`/`durableObjectsDumboDriver`. 14/14 bundle tests green. Codex review: 1 finding (allowlist admitted the test harness subtree) — fixed as described.
- [x] T07 — Full green: `npm run build && npm run lint && npm run test` all green (1302 unit + 487 int + 606 e2e passed, PostgreSQL via Testcontainers included), `test:bundles` 14/14, `pongoDriverResolution` 12/12. `test:sqlite` shows exactly the known 8: 4 pre-existing d1 generic-spec failures, 1 DO red by user decision, 3 flaky sqlite3 parallel-run failures (green in isolation). Finding: `*.int.generic.spec.ts` files never match the `".int.spec"` filter of `npm run test`, so the pre-existing d1 failures are invisible to CI; they surface only under the `sqlite` path filter. No code changed in T07 — Codex review skipped.
- [x] T08 — Draft PR opened on the fork (kaluzaaa/Pongo, base main), English, prose description; branch pushed.
