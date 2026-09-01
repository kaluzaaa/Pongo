# 001 — Cloudflare Durable Objects driver for Dumbo and Pongo

## Goal

Add a `SQLite:durable-objects` driver to Dumbo and Pongo. The driver runs inside a
Cloudflare Durable Object (DO) and talks to the DO's own SQLite through
`ctx.storage.sql` and `ctx.storage.transaction()`.

Constraints from the brief:

- Driver name `SQLite:durable-objects`, directory `storage/sqlite/durableObjects`
  in both packages, exported through the existing `./cloudflare` entry next to D1.
- Take the D1 driver shape: binding object instead of a connection string, ambient
  client, singleton pool. Do not take the D1 transaction shape (`not supported`
  error plus a no-op mode). Implement real transactions on the asynchronous
  `ctx.storage.transaction()`. `storage.transactionSync()` is forbidden.
- Copy the D1 driver and every D1 spec as a baseline commit first, then refactor
  the copies. Keep spec scenarios and assertions unchanged; adapt only setup.
  For transaction specs the brief allows choosing the sqlite3 specs over the D1
  ones ("pick and justify").
- Tests run in plain Node with programmatic Miniflare, without
  `@cloudflare/vitest-pool-workers`. `SqlStorage` is reachable only inside workerd,
  so the tests need a bridge into the DO, including for transactions.
- Keep the pool a singleton. Leave the `returns the new connection each time`
  test red (the D1 original is red on `main` too).

## Experiment (done before this plan)

Scripts: a SQLite-backed DO (`useSQLite: true`) in Miniflare 4.20260721
(workerd 1.20260721), driven from Node 22 through `mf.getDurableObjectNamespace()`.

| #   | Check                                                                                                                                                  | Result                                                                                                                                                                                                                                                                              |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | RPC method on a DO stub through the Miniflare magic proxy                                                                                              | Works. `await stub.exec('SELECT 1')` returns structured data.                                                                                                                                                                                                                       |
| 2   | Change counting                                                                                                                                        | `SELECT changes()` right after the statement is exact. `cursor.rowsWritten` counts index rows too (1 insert into a table with one index reports 2), `rowsWritten` for UPDATE reported 0.                                                                                            |
| 2b  | Multi-statement `exec`                                                                                                                                 | `INSERT ... VALUES (?, ?); SELECT changes()` throws `When executing multiple SQL statements in a single call, only the last statement can have parameters.` So statement and `changes()` are two `exec` calls.                                                                      |
| 3   | Parameter binding types                                                                                                                                | `bigint` throws `TypeError: Cannot convert a BigInt value to a number`. `boolean` binds as text `'true'`. `Date` binds as `toString()` text. `undefined` binds as NULL. Objects bind as `[object Object]`. Numbers bind as REAL (`typeof(?)` = `real`).                             |
| 4   | SQL transaction statements                                                                                                                             | `BEGIN`, `BEGIN IMMEDIATE`, `SAVEPOINT`, `COMMIT` all throw: `To execute a transaction, please use the state.storage.transaction() or state.storage.transactionSync() APIs instead of the SQL BEGIN TRANSACTION or SAVEPOINT statements...`                                         |
| 4b  | Pragmas and functions                                                                                                                                  | `PRAGMA foreign_keys` reads 1 by default and can be set. `PRAGMA table_info` works. `PRAGMA journal_mode` → `not authorized: SQLITE_AUTH`. `sqlite_version()` → `not authorized to use function: sqlite_version ...: SQLITE_ERROR`. `sqlite_master`, JSON functions and `->>` work. |
| 5   | Promise bridge inside the DO: `begin()` starts `storage.transaction(closure)`, closure awaits a deferred, `commit()` resolves it                       | Commit persists the rows written between begin and commit. Rollback (reject the deferred) discards them; `await transaction` rethrows the rejection reason. A closure that throws is still invoked and the rejection carries its error.                                             |
| 5c  | Nested `storage.transaction()` while an outer one is open                                                                                              | Works as a savepoint: inner rollback keeps outer writes (`ids: [1, 3]`). The inner closure starts immediately, inside the outer critical section.                                                                                                                                   |
| 5d  | Timers and subrequests created after `begin()` returned                                                                                                | Delivered inside the transaction (timer 29 ms, service-binding fetch answered). A timer created outside any transaction and awaited from inside one deadlocks.                                                                                                                      |
| 5e  | Three bridged transactions started concurrently from one event (`Promise.all`), each with its own `storage.transaction()`                              | workerd serializes them strictly: `a` begins, runs, commits; then `b` begins, sees `a`'s row, rolls back; then `c`. Final ids `[1, 3]`. Sibling transactions are isolated by the platform.                                                                                          |
| 6   | Separate RPC calls `beginTxn()` then `exec()` while the transaction is open                                                                            | `exec()` never arrives (input gate). workerd then aborts: `A call to blockConcurrencyWhile() in a Durable Object waited for too long. The call was canceled and the Durable Object was reset.`                                                                                      |
| 7   | `RpcTarget` created inside the open transaction and returned to Node                                                                                   | Same abort as 6. Calls on the returned stub are new events and wait on the input gate.                                                                                                                                                                                              |
| 8   | Reverse channel: the closure pulls commands from Node over a `serviceBindings` function, executes them with `ctx.storage.sql.exec`, posts results back | Works: commit, rollback, statement errors inside the transaction (transaction stays open, later commit persists the good rows). Plain RPC `exec` during the open transaction is blocked, as expected.                                                                               |

Source confirmation: `DurableObjectStorage::transaction` in workerd
(`src/workerd/api/actor-state.c++`) wraps the callback in
`context.blockConcurrencyWhile(...)`; `startTransaction()` is where the SQLite
backend issues `BEGIN TRANSACTION`.

Conclusions used by the design:

1. Inside a DO, Dumbo's `begin/commit/rollback` bridge to `storage.transaction()`
   with a deferred promise. This is the production path and it works.
2. Two transactions that each own a `storage.transaction()` call are serialized by
   workerd when they are siblings and nested (savepoint) when one starts from the
   other's continuation. The driver gets isolation for free by giving every
   pool-level transaction its own closure.
3. From Node, statements inside an open transaction must travel through a channel
   that the DO opened from inside the closure (a subrequest). New inbound events
   are blocked by the input gate for the whole transaction, which is exactly how
   sibling transactions get queued.

## Design

### Public API (Dumbo, `@event-driven-io/dumbo/cloudflare`)

```ts
import {
  durableObjectsPool,
  durableObjectsDumboDriver,
} from '@event-driven-io/dumbo/cloudflare';

export class MyObject extends DurableObject {
  pool = durableObjectsPool({ storage: this.ctx.storage });
  // or: dumbo({ driver: durableObjectsDumboDriver, storage: this.ctx.storage })
}
```

Types and factories (all under `storage/sqlite/durableObjects`; every export name
carries the `durableObjects` / `DurableObjects` prefix so the `export *` in
`cloudflare.ts` cannot collide with the D1 names):

- `DurableObjectsDriverType = 'SQLite:durable-objects'`.
- `DurableObjectsStorage` — the structural subset of `DurableObjectStorage` the
  driver needs: `{ sql: { exec(query, ...bindings) }, transaction(closure) }`.
  `exec` may return the cursor or a promise of it, so the same client code runs
  against the real synchronous `SqlStorage` and against the asynchronous Node
  test proxy. The cursor subset is `{ toArray(); one() }`.
- `durableObjectsClient({ storage, serializer })` → `DurableObjectsClient`
  (`SQLiteClient & { storage }`).
  - `query` = `storage.sql.exec(...).toArray()`.
  - `command` = `exec(statement)` then `exec('SELECT changes() AS changes')` for
    `rowCount` (experiment 2b rules out one multi-statement call with
    parameters). Inside a Durable Object `exec` is synchronous and the client
    calls the pair without an `await` between them, so the pair is atomic. When
    `exec` returns a promise (the Node test proxy) the client awaits it; there
    the harness serializes calls per relay session. No client-level lock: a lock
    held by a call that waits on the input gate (the harness's "other event")
    would deadlock the open transaction.
  - `batchQuery` / `batchCommand` run statements one by one; `batchCommand`
    throws `BatchCommandNoChangesError(i)` on `assertChanges` like D1.
  - Bindings: `boolean` → `1`/`0` (experiment 3). The formatter already maps
    `bigint` → string, `Date` → ISO string and every object (including
    `ArrayBuffer`) → JSON, same as sqlite3 and D1.
- `durableObjectsConnection(options)` — ambient connection built with
  `sqliteAmbientClientConnection`, `errorMapper: mapDurableObjectsError`,
  `initTransaction: durableObjectsTransaction`. No session helpers.
- `durableObjectsTransaction(...)` — see "Transaction bridge".
- `durableObjectsPool(options)` — see "Pool".
- `durableObjectsDumboDriver`, `useDurableObjectsDumboDriver()`,
  `DurableObjectsDumboOptions`, `DurableObjectsDumboConnectionOptions`.
  `canHandle` = `driverType === 'SQLite:durable-objects' && 'storage' in options`.
- `mapDurableObjectsError(error)` — DO errors are plain `Error`s whose message ends
  with `: SQLITE_<CODE>` and optionally `(extended: SQLITE_<CODE>_<DETAIL>)`.
  Mapping: constraint text → `UniqueConstraintError` / `ForeignKeyViolationError`
  / `NotNullViolationError` / `CheckViolationError` /
  `IntegrityConstraintViolationError`; `SQLITE_<CODE>` → same table as D1;
  the `state.storage.transaction()` guidance message → `InvalidOperationError`;
  `blockConcurrencyWhile() ... waited for too long` and `Durable Object reset` →
  `ConnectionError`; memory/limit exceeded → `InsufficientResourcesError`;
  fallback `DumboError(500)`.

The D1 `execute/d1SqlExecutor.ts` and its barrel `execute/index.ts` are deleted
in the same task that rewrites their consumers (transaction, driver index). The
connection and the transaction use core
`sqliteSQLExecutor(driverType, serializer, undefined, mapDurableObjectsError)`.
The copied specs in `execute/` stay and are adapted in T05.

### Transaction bridge

Dumbo drives `begin()`, `commit()`, `rollback(error)` (and `savepoint(level)`,
`releaseSavepoint(level)`, `rollbackToSavepoint(level)` through core
`databaseTransaction`). `storage.transaction(closure)` is closure-scoped. The
bridge keeps a stack of open closures:

```ts
type OpenTransaction = { finished: Deferred<void>; done: Promise<void> };

const open = async (): Promise<OpenTransaction> => {
  const started = deferred<void>();
  const finished = deferred<void>();
  const done = storage.transaction(async () => {
    started.resolve();
    await finished.promise;
  });
  // A rejection before the closure ran (object reset, storage failure) must not
  // hang begin(); after the closure started this is a no-op.
  done.catch((error) => started.reject(error));
  await started.promise; // the caller now continues under the transaction's critical section
  return { finished, done };
};

const close = async (
  { finished, done }: OpenTransaction,
  rollback: boolean,
) => {
  if (!rollback) {
    finished.resolve();
    await done; // commit; rethrows workerd commit errors
    return;
  }
  finished.reject(new RollbackSignal());
  try {
    await done;
  } catch (error) {
    if (!(error instanceof RollbackSignal)) throw error;
  }
};
```

- `begin` → `open()` pushed on the stack. If `open()` rejects, `begin` calls
  `options.close(client, error)` before rethrowing so the connection's
  `currentTransaction` is released. `commit` → pop and `close(top, false)`.
  `rollback` → pop and `close(top, true)`; with an empty stack it only releases.
  Savepoints → the same on nested closures (`useSavepoints: true`). Without
  savepoints nested levels are counted by core `databaseTransaction` and only
  the outermost closure exists.
- `commit` / `rollback` call `options.close(client, error)` in `finally` (same as
  D1).
- `execute` before `begin()` throws
  `InvalidOperationError('Transaction has not been started. Call begin() first.')`.
- `DurableObjectsTransactionOptions = DatabaseTransactionOptions & { useSavepoints?: boolean }`.
  No `mode`: workerd owns `BEGIN`.

### Pool

`durableObjectsPool` wraps `createSingletonConnectionPool` (one ambient connection,
one client, same as D1) and overrides two members:

- `pool.transaction(options)` and `pool.withTransaction(handle, options)` create a
  **new transaction object per call** (`durableObjectsTransaction` bound to the
  singleton client). Each such transaction owns its own `storage.transaction()`
  closure, so workerd serializes siblings started from one event (experiment 5e)
  and nests a transaction started from inside another one (experiment 5c). This
  gives the same guarantees as the sqlite3 pool's writer guard: pool-level
  transactions never share a `BEGIN`, a failing sibling rolls back only itself.
- `connection.transaction()` / `connection.withTransaction()` keep the core
  behaviour: one shared `currentTransaction` per connection object, nesting by
  counter (`allowNestedTransactions`) or by savepoint (`useSavepoints`).
  Concurrent `withTransaction` calls on one connection object therefore nest
  into one transaction; that is Dumbo's contract for a shared connection
  object, and the sqlite3 specs that exercise it assert only row counts.
  Isolation between concurrent transactions is a pool-level guarantee.
- `pool.execute.*` and `pool.withConnection` are the singleton's. Statements issued
  while a transaction is open on the same event run inside it (single SQLite
  session), which is what sqlite3's ALS reentrancy emulates.
- Transaction scope (Node only): `pool.withTransaction` runs
  `executeInTransaction(transaction, handle)` inside
  `durableObjectsTransactionScope.run({ parent: current() }, ...)`, an
  `AsyncLocalStorage` obtained through `process.getBuiltinModule('node:async_hooks')`.
  Inside workerd `process` is undefined, the scope is `undefined`, and the pool
  skips it: workerd tracks critical sections natively. The scope exists so the
  Node test proxy can tell "inside this transaction's flow" from "another event"
  (see harness). The helper that builds the ALS wrapper is the one the sqlite3
  singleton pool already has (`createSQLiteConnectionContext`); it moves to
  `storage/sqlite/core/pool/asyncContext.ts` as a generic
  `createAsyncContext<Store>()` and the sqlite3 pool imports it from there.
- Missing `storage`, `client` and `connection` →
  `InvalidOperationError('Durable Objects storage or connection is required')`.

Tradeoffs (documented in code comments and in the PR):

- Between `begin()` and `commit()` the DO delivers no new events (fetch, RPC,
  alarms, WebSocket messages). Only work started from the transaction's own
  continuation runs (timers, subrequests, storage). Awaiting something started
  before `begin()` from inside the transaction deadlocks until workerd aborts
  the object. This is inherent to `storage.transaction()`, not to the bridge.
- A transaction never committed or rolled back keeps the object blocked until
  the workerd timeout resets it. `withTransaction` always settles the closure;
  manual `transaction()` users own that responsibility.
- Sibling transactions from one event wait for each other inside `begin()`.
  A handle that awaits a sibling's result deadlocks (the sibling cannot start).

### Test harness (Node + programmatic Miniflare)

Location: `packages/dumbo/src/storage/sqlite/durableObjects/testing/`, exported
from the driver index (and so from `./cloudflare`). Pongo specs consume Dumbo
through the built package, so the harness has to be public. It does not import
`miniflare`; it only needs global `Request`/`Response`.

- `durableObjectsTestWorkerScript` — ES module source for Miniflare
  (`modules: true`). Defines `class DumboDurableObject extends DurableObject`
  with RPC methods:
  - `exec(query, params)` → `{ rows, rowsRead, rowsWritten }` from
    `this.ctx.storage.sql.exec(query, ...params).toArray()`; runs in its own
    event, so it autocommits.
  - `beginTransaction(sessionId)` → starts `this.ctx.storage.transaction(loop)`,
    passes the settled outcome to `ctx.waitUntil`, returns `'started'`. `loop`
    POSTs a message to `this.env.RELAY.fetch('http://relay/<sessionId>')`, reads
    the next command from the response body and acts on it:
    - `exec { query, params }` → runs `this.ctx.storage.sql.exec`, next message
      is `result { rows, rowsRead, rowsWritten }` or `error { message }` (the
      transaction stays open, as in experiment 8).
    - `begin` → runs a nested `this.ctx.storage.transaction(loop)` on the same
      session (savepoint, experiment 5c); after it settles the outer loop sends
      `committed` or `rolledBack { message }` as its next message.
    - `commit` → the loop returns. `rollback` → the loop throws `RollbackSignal`.
    - The first message of every loop is `began`; after the outermost loop
      settles the DO sends `committed` or `rolledBack { message }` and the relay
      answers `ack`.
  - Transport: JSON. Numbers, strings and `null` round-trip; BLOB columns
    (`ArrayBuffer`) are not supported by the harness. Dumbo and Pongo never
    write them (the formatter serializes objects to JSON).
- `durableObjectsStorageRelay()` → `{ handler, session(id) }`. `handler` is the
  `serviceBindings` function: it parses the session id from the URL, queues the
  DO message, and answers with the next Node command (long poll). `session(id)`
  gives `nextMessage()` and `send(command)`.
- `remoteDurableObjectsStorage({ stub, relay })` → `DurableObjectsStorage`. It
  routes every call by the transaction scope published by the pool
  (`durableObjectsTransactionScope.current()`, a chain of `{ parent, session? }`):
  - `transaction(closure)`:
    1. Active session = nearest scope in the chain that owns a relay session,
       else the unscoped slot (the session of an explicit
       `pool.transaction().begin()` flow such as a Pongo session). If there is
       one → send `begin` on it (nested transaction). A scoped call made from
       inside an explicit flow is nested-from-within in workerd too; a new RPC
       would block on the input gate.
    2. Otherwise → start a new session with `stub.beginTransaction(id)` (fire
       and forget; the RPC is queued by the input gate while another transaction
       is open, which is the sibling serialization of experiment 5e) and attach
       it to the current scope, or to the unscoped slot when there is no scope.
       Only scoped (`pool.withTransaction`) siblings are therefore serialized;
       explicit siblings nest in the harness. No copied spec starts explicit
       siblings.
    3. Await `began`, run `closure()`, send `commit` (closure resolved) or
       `rollback` (closure rejected), await `committed` / `rolledBack`, detach the
       session, resolve with the closure result or reject with the closure
       error, mirroring the real API.
  - `sql.exec(query, ...bindings)`: nearest active session in the scope chain,
    else the unscoped session, → relay `exec`; no session → `stub.exec` (a
    separate event, blocked while any transaction is open). Returns a promise
    of `{ toArray, one, rowsRead, rowsWritten }`; `error` messages become
    `Error(message)` so `mapDurableObjectsError` sees the workerd text.
- `durableObjectsMiniflare(Miniflare)` → `{ storage, dispose }`: builds the
  Miniflare instance (`compatibilityDate`, `durableObjects: { DB: { className:
'DumboDurableObject', useSQLite: true } }`, `serviceBindings: { RELAY: relay.handler }`),
  fetches the namespace and returns the remote storage. It takes the `Miniflare`
  class as an argument so the harness module itself never imports `miniflare`.

Spec setup pattern (replaces the D1 `d1Databases` block):

```ts
import { Miniflare } from 'miniflare';
import { durableObjectsMiniflare } from '..'; // or from '@event-driven-io/dumbo/cloudflare'

let env: Awaited<ReturnType<typeof durableObjectsMiniflare>>;
beforeEach(async () => {
  env = await durableObjectsMiniflare(Miniflare);
});
afterEach(() => env.dispose());
// pools: durableObjectsPool({ storage: env.storage })
```

### Pongo (`@event-driven-io/pongo/cloudflare`)

`storage/sqlite/durableObjects/index.ts` mirrors the D1 Pongo driver:
`durableObjectsDriver`, `useDurableObjectsPongoDriver()`,
`DurableObjectsDatabaseDriverOptions = PongoDriverOptions<typeof dumboDriver> & { storage?, transactionOptions? }`.
No `pongoDriver` alias: the D1 module already exports that name through the same
`export *` in `cloudflare.ts`. Missing storage and connection →
`PongoError('Durable Objects storage or connection is required')`.

```ts
const pongo = pongoClient({
  driver: durableObjectsDriver,
  storage: this.ctx.storage,
});
```

### Spec selection

Rule from the brief: scenarios and assertions stay as written; only setup changes
(binding object, driver name, harness, error text where the D1 text names D1).
Scenarios that describe a D1-only or sqlite3-only mechanism with no Durable
Objects equivalent are dropped and listed here. Nothing else is dropped.

Copied D1 specs:

- dumbo: `connections/connection.int.spec.ts`, `connections/connection.int.generic.spec.ts`
  (the `returns the new connection each time` test stays red on purpose),
  `execute/batchCommand.int.spec.ts`, `execute/errorMapper.int.spec.ts`,
  `formatter/sqlFormatter.int.spec.ts`, `durableObjectsErrors.unit.spec.ts`,
  `errors/errorMapper.unit.spec.ts` (inputs rewritten to workerd message
  formats). Dropped from `errorMapper.unit.spec.ts`, no DO equivalent:
  `D1_TYPE_ERROR`, `D1_COLUMN_NOTFOUND`, `D1_DUMP_ERROR`, `D1_SESSION_ERROR`,
  overload and network messages.
- pongo: `storage/sqlite/durableObjects/driver.unit.spec.ts`, `driver.type.spec.ts`,
  `versioningCache.int.spec.ts`, `e2e/sqlite/durableObjects/durableObjects.connections.int.spec.ts`,
  `durableObjects.e2e.spec.ts`, `durableObjects.optimistic-concurrency.e2e.spec.ts`.

Transactions: the D1 `transactions/transactions.int.spec.ts` asserts
`D1TransactionNotSupportedError` and "NOT roll back" counts, which contradict real
transactions, so it is dropped as a whole and replaced by the sqlite3
`transactions/transactions.int.spec.ts`. From that spec every scenario is kept,
including the whole "concurrent transactions on dual pool" block (the pool
design above makes them hold: siblings are serialized by workerd, a plain write
from the test body is another event and waits for the transaction, a plain
write inside the handle is inside the transaction, concurrent
`connection.withTransaction` calls nest and the asserted count holds).
Dropped, no DO equivalent:

- `accepts transaction mode DEFERRED / IMMEDIATE / EXCLUSIVE`,
  `accepts both mode and readonly in transaction options` and the
  `transaction modes` block: DO has no `BEGIN` modes (experiment 4).
- The `in-memory` / `file` loop collapses to one DO storage
  (`describe('transactions with durable objects storage')`).
- Setup options `defaultTransactionMode` and `singleton: true` are removed
  from pool options (no modes; always singleton).
- sqlite3 `transactionErrorSuppression.int.spec.ts`: it closes the database to
  make `ROLLBACK` fail; an ambient DO connection's `close()` is a no-op, so the
  scenario would pass without exercising error suppression.

Known state on `main` (verified by running the D1 spec): `connection.int.generic.spec.ts`
fails 4 tests — `returns the new connection each time`, and three transaction
tests that need `mode: 'session_based'` (`connects using ambient connected
connection with transaction`, `... not-connected connection with transaction`,
`... in withConnection and withTransaction scope`). For Durable Objects the three
transaction tests pass; only the first stays red.

## Tasks

Every task: scenario first (Given / When / Then), then the work, then a Codex
review (`codex exec review --uncommitted`) and one commit `Txx: <what changed>`.

### T01 — Dumbo baseline copy

Scenario: Given `packages/dumbo/src/storage/sqlite/durableObjects/` holds
verbatim copies of the D1 driver and specs plus the sqlite3 transaction spec,
When `npm run build:ts` runs and the copied specs run, Then the build passes and
the copied specs behave exactly like their originals (D1 copies: 4 known-red
generic tests; sqlite3 copy: green).

Work: copy `d1/**` → `durableObjects/**`; copy sqlite3
`transactions/transactions.int.spec.ts` →
`durableObjects/transactions/transactions.sqlite3.int.spec.ts` with its two
driver imports pointed at `../../sqlite3` (the only edit; `..` would resolve to
the copied D1 index). Nothing exported yet.

### T02 — Pongo baseline copy

Scenario: Given `packages/pongo/src/storage/sqlite/durableObjects/` and
`packages/pongo/src/e2e/sqlite/durableObjects/` hold verbatim copies of the D1
driver and specs, When `npm run build:ts` runs and the copied specs run, Then the
build passes and the specs are green against D1.

Work: copy `storage/sqlite/d1/**` and `e2e/sqlite/d1/*`. Nothing exported yet.

### T03 — Test harness and transaction scope

Scenario: Given a Miniflare DO from `durableObjectsMiniflare(Miniflare)`, When
`testing/remoteStorage.int.spec.ts` runs exec, a committed transaction, a
rolled-back transaction, a statement error inside a transaction, a nested
transaction and two sibling transactions started concurrently from scoped
flows, Then rows and ordering match experiments 5, 5c, 5e and 8.

Work: `storage/sqlite/core/pool/asyncContext.ts` (`createAsyncContext<Store>()`,
moved from the sqlite3 singleton pool, which imports it from there);
`durableObjects/transactions/transactionScope.ts`
(`durableObjectsTransactionScope`); `durableObjects/testing/` with
`durableObjectsTestWorkerScript`, `durableObjectsStorageRelay`,
`remoteDurableObjectsStorage`, `durableObjectsMiniflare`, and the spec.
Done: that spec and the sqlite3 specs green; `npm run build:ts` passes.

### T04 — Driver refactor (Dumbo)

Scenario: Given `durableObjectsPool({ storage })` over the harness storage, When
two `pool.withTransaction` calls run concurrently and the second throws, Then
the first commits and the second rolls back only its own rows; and Given a
workerd error message, When `mapDurableObjectsError` maps it, Then the
DumboError subtype matches the mapping table.

Work: refactor the copies into `durableObjectsClient`, `durableObjectsConnection`,
`mapDurableObjectsError` (+ `errors/errorMapper.unit.spec.ts` rewritten to workerd
messages), `durableObjectsTransaction`, `durableObjectsPool`, driver `index.ts`,
`cloudflare.ts` export, `durableObjectsErrors.unit.spec.ts`; delete
`execute/d1SqlExecutor.ts` and `execute/index.ts` (their consumers are rewritten
in the same task). Done: `npm run build:ts` and `npm run lint` pass; unit specs
green.

### T05 — Dumbo int specs

Scenario: Given the copied int specs adapted to `durableObjectsMiniflare` and the
sqlite3-derived transaction spec renamed to `transactions/transactions.int.spec.ts`
(drops per "Spec selection"), When `vitest run src/storage/sqlite/durableObjects`
runs, Then only `returns the new connection each time` fails.

### T06 — Pongo driver

Scenario: Given `pongoClient({ driver: durableObjectsDriver, storage })`, When a
versioned collection is read, handled and replaced, Then the D1
`versioningCache` assertions hold; and Given no storage and no connection, When
the driver builds a database, Then it throws
`PongoError('Durable Objects storage or connection is required')`.

Work: `storage/sqlite/durableObjects/index.ts`, `cloudflare.ts` export,
`driver.unit.spec.ts`, `driver.type.spec.ts`, `versioningCache.int.spec.ts`.
Done: `npm run build` (dumbo dist first), those specs green.

### T07 — Pongo e2e specs

Scenario: Given the copied e2e specs renamed to `durableObjects.*` with the
harness setup and without `mode: 'session_based'`, When they run, Then every D1
assertion holds, including the transaction scenarios.

### T08 — Bundle boundaries

Scenario: Given the built dist, When `npm run test:bundles` runs, Then it is
green with `durableObjects/` accepted in both `cloudflare` regexes and
`durableObjectsDriver` / `durableObjectsDumboDriver` imported in the package
type checks next to the D1 drivers.

### T09 — Full run

Scenario: Given the branch, When
`cd src && npm run build && npm run lint && npm run test:bundles && npm run test`
runs (PostgreSQL via Docker), Then every suite passes except the intentionally
red `returns the new connection each time` in the Durable Objects generic spec
and the 4 pre-existing D1 failures on `main`. Record the counts in this file.

### T10 — Pull request

Scenario: Given the green branch, When it is pushed to `kaluzaaa/Pongo` as
`cloudflare_durable_objects`, Then a draft PR (base `main`) exists in the fork
with the description in the repository's PR style.

## Known gaps and risks

- `returns the new connection each time` in `connection.int.generic.spec.ts` is
  red by decision (singleton pool; same as D1 on `main`).
- The `blockConcurrencyWhile` timeout is not configurable; a stuck transaction
  resets the object. The driver does not add its own deadline.
- Bindings: the formatter serializes every object to JSON, so `ArrayBuffer`
  parameters are not supported (same as sqlite3 and D1). Numbers bind as REAL;
  SQLite column affinity converts them on write and compares them numerically.
- Explicit `pool.transaction().begin()` siblings nest in the Node harness (they
  are serialized in workerd). No copied spec depends on it.
- Not verified inside a deployed Worker: whether the Dumbo core bundle needs
  `nodejs_compat` at runtime (same exposure as the existing D1 driver).

## Codex reviews

### Plan, round 1

Blocking defects and resolutions:

1. `pongoDriver` alias collides with the D1 export → removed the alias.
2. Concurrent pool transactions collapsed into one nested transaction → pool now
   creates a transaction object per call; workerd serializes siblings (verified
   in experiment 5e). All sqlite3 concurrency scenarios are kept.
3. `begin()` hangs when `storage.transaction()` rejects before the closure runs →
   the rejection propagates to `started` and `begin` releases the connection's
   `currentTransaction`.
4. `SELECT changes()` race between two `exec` calls → client-level lock
   (multi-statement with parameters is rejected by workerd, experiment 2b).
5. Relay protocol lacked `begin` → protocol now defines `begin`, `exec`,
   `commit`, `rollback` and the nested loop.

Plan defects: T04 no longer deletes the `execute/` specs; spec drops are limited
to scenarios without a DO equivalent and listed; the full run states which
failures are expected; T01/T02 get a Codex review; every task has a
Given/When/Then. Additional: `ArrayBuffer` claim corrected; bundle task covers
the package type checks. Rejected: "the repository contains one known-red
scenario" — running `vitest run src/storage/sqlite/d1` on `main` fails 4 tests
in `connection.int.generic.spec.ts` (listed in "Spec selection").

### Plan, round 2

Blocking defects and resolutions:

1. Verbatim sqlite3 spec copies import `sqlite3Pool` from `..` → T01 points the
   two driver imports at `../../sqlite3`.
2. Deleting `execute/index.ts` before its consumers are rewritten breaks the
   build → the driver refactor is one task (T04) and one commit.
3. The client lock covered only commands while `execute.query` can write →
   resolved after the review by dropping the lock: the production path runs
   statement and `changes()` synchronously (atomic by construction), the harness
   serializes per session. A lock would deadlock the harness when a call that
   emulates another event waits on the input gate.
4. 20 concurrent `connection.withTransaction` calls nest instead of serializing
   → rejected as a defect: the scenario asserts the row count, which holds;
   nesting on a shared connection object is Dumbo's contract
   (`transactionFactoryWithDbClient`), stated in "Pool". Isolation is a
   pool-level guarantee and is covered by the sibling scenarios.
5. `transactionErrorSuppression` cannot force a rollback failure on a DO →
   dropped, listed under "Spec selection".

Additional: explicit-flow nesting rule added to the harness routing (unscoped
session → nested `begin`); harness transport limitation stated (no BLOBs);
tasks restructured scenario-first.

### Task reviews

- T01, T02 (7fc1f8f, 7a06854): no defects. Codex confirmed the 29 copies are
  byte-identical to their sources apart from the documented import, `build:ts`
  and lint pass; vitest could not run in its sandbox, so the spec runs were done
  outside it: dumbo copies 160 passed / 4 known-red, pongo copies 156 passed.
- T03 (f9f689c): three defects, all fixed forward in the T04 commit:
  1. a scoped session was not tied to its proxy, so a second remote storage
     inside the same scope would have sent SQL to the wrong object → sessions
     carry an `owner`, foreign sessions are skipped;
  2. the relay serialized single exchanges, not statement + `changes()` pairs →
     the object now reads `changes()` in the same event as the statement and
     the harness cursor exposes it; the client uses it when present (workerd
     cursors do not have it and keep the synchronous pair);
  3. relay session entries were never removed → dropped on `ended` and `abort`.
- T04 (0cd7642): five defects, fixed forward in the T05 commit:
  1. a scope held one session, so a second storage proxy inside the same flow
     overwrote the first one's → scopes hold one session per proxy
     (`sessions: Map`), with a two-object regression scenario in the harness spec;
  2. `begin`/`commit`/`rollback` rethrew `storage.transaction()` failures
     unmapped → they go through `mapDurableObjectsError` (object reset and
     storage timeout become `ConnectionError`);
  3. a `client` without `storage` was rejected → the connection and the pool
     accept a client alone; the error fires only when storage, client and
     connection are all missing;
  4. `pool.transaction()` after `pool.close()` returned a transaction → the pool
     tracks `closed` and throws like the core singleton pool;
  5. pool-level `withTransaction` dropped the caller's abort context → it
     rejects when already aborted and passes `Abort.from(options)` to the handle.
- T06 (3991e67, recommitted as the Pongo-only change): one defect — the first
  commit had swept the staged Dumbo transaction spec rename of T05 into T06 →
  recommitted with the five Pongo files only; T05 carries the Dumbo spec.
- T05: one hang found by the spec run — a statement issued between `begin()`
  and the object's `began` (a nested-by-counter participant of a shared
  connection transaction) left as a separate RPC and waited on the input gate →
  the harness marks the session active before `began` arrives and queues such
  statements on it.
- T05 (7d4fcb1): three defects, fixed forward in the follow-up commit:
  1. pool-level `withTransaction` bypassed the singleton's operation guard, so
     a graceful `close()` could finish during a transaction → it now runs
     through `inner.withConnection`, which also forwards the abort context of
     a forced close; regression scenario in the pool spec;
  2. spec comments and one title still made D1 claims → reworded;
  3. the singleton-setting scenario had lost `singleton: true` → restored.
- T07 (6a1e02a), T08 (a76a644): no defects.

## Full run (T09)

`cd src && npm run build && npm run lint && npm run test:bundles && npm run test`
on a76a644 (2026-09-02, Node 22.23.1, Docker for PostgreSQL):

| Step                   | Result                          |
| ---------------------- | ------------------------------- |
| `npm run build`        | pass                            |
| `npm run lint`         | pass                            |
| `npm run test:bundles` | 14 passed                       |
| `npm run test:unit`    | 88 files, 1305 passed           |
| `npm run test:int`     | 46 files, 507 passed            |
| `npm run test:e2e`     | 11 files, 606 passed, 5 skipped |

The intentionally red `returns the new connection each time` and the four
pre-existing D1 failures never reach `npm run test`: its filters
(`".unit.spec"`, `".int.spec"`, `".e2e.spec"`) do not match
`connection.int.generic.spec.ts`. Run that file directly to see them:
`cd src/packages/dumbo && npx vitest run src/storage/sqlite/durableObjects/connections/connection.int.generic.spec.ts`
(10 passed, 1 failed).

Direct runs of the Durable Objects folders without file parallelism, after
the T05 follow-up (cf8dff9):
dumbo `src/storage/sqlite/durableObjects` 117 passed + 1 intentionally red;
pongo `src/storage/sqlite/durableObjects` and `src/e2e/sqlite/durableObjects`
156 passed.
