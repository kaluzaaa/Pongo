/* eslint-disable no-restricted-syntax -- the harness emulates workerd, which reports SQL failures as plain Errors */
import type {
  DurableObjectsSqlCursor,
  DurableObjectsSqlRow,
  DurableObjectsStorage,
} from '../connections/durableObjectsStorage';
import {
  durableObjectsTransactionScope,
  type DurableObjectsTransactionScope,
} from '../transactions/transactionScope';
import type {
  DurableObjectsRelayCommand,
  DurableObjectsRelayMessage,
  DurableObjectsRelaySession,
  DurableObjectsStorageRelay,
} from './relay';

export type DurableObjectsTestExecResult =
  | {
      ok: true;
      rows: DurableObjectsSqlRow[];
      changes: number;
      rowsRead: number;
      rowsWritten: number;
    }
  | { ok: false; message: string };

/** Structural view of the Miniflare stub for the test Durable Object. */
export type DurableObjectsTestStub = {
  exec: (
    query: string,
    params: unknown[],
  ) => Promise<DurableObjectsTestExecResult>;
  beginTransaction: (sessionId: string) => Promise<string>;
};

export type RemoteDurableObjectsStorageOptions = {
  stub: DurableObjectsTestStub;
  relay: DurableObjectsStorageRelay;
};

type ActiveSession = {
  /** The storage proxy that opened the session; other proxies ignore it. */
  owner: object;
  relaySession: DurableObjectsRelaySession;
  chain: Promise<void>;
};

type ClosureOutcome<Result> =
  { ok: true; value: Result } | { ok: false; error: unknown };

const settleClosure = async <Result>(
  closure: () => Promise<Result>,
): Promise<ClosureOutcome<Result>> => {
  try {
    return { ok: true, value: await closure() };
  } catch (error) {
    return { ok: false, error };
  }
};

const toError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error));

type RolledBackMessage = Extract<
  DurableObjectsRelayMessage,
  { type: 'rolledBack' } | { type: 'ended' }
>;

const rolledBack = (
  message: DurableObjectsRelayMessage,
): message is RolledBackMessage =>
  message.type === 'rolledBack' ||
  (message.type === 'ended' && message.outcome === 'rolledBack');

const cursorOf = <Row extends DurableObjectsSqlRow>(result: {
  rows: DurableObjectsSqlRow[];
  changes: number;
  rowsRead: number;
  rowsWritten: number;
}): DurableObjectsSqlCursor<Row> & {
  rowsRead: number;
  rowsWritten: number;
} => ({
  toArray: () => result.rows as Row[],
  one: () => {
    if (result.rows.length !== 1)
      throw new Error(`Expected exactly one row, got ${result.rows.length}`);
    return result.rows[0] as Row;
  },
  changes: result.changes,
  rowsRead: result.rowsRead,
  rowsWritten: result.rowsWritten,
});

/**
 * `DurableObjectsStorage` implementation that drives a real Durable Object from
 * Node: statements outside a transaction go through a plain RPC call, and
 * statements inside one travel over the relay session opened by the object.
 */
export const remoteDurableObjectsStorage = ({
  stub,
  relay,
}: RemoteDurableObjectsStorageOptions): DurableObjectsStorage => {
  const owner = {};
  const unscoped: { session: ActiveSession | undefined } = {
    session: undefined,
  };

  // A scope holds one session per storage proxy, so two proxies (two objects)
  // used inside one transaction flow do not overwrite each other.
  const ownSession = (
    scope: DurableObjectsTransactionScope,
  ): ActiveSession | undefined =>
    scope.sessions?.get(owner) as ActiveSession | undefined;

  // Nearest session of this proxy in the scope chain; sessions of other
  // proxies (other Durable Objects) are skipped.
  const scopedSession = (): ActiveSession | undefined => {
    let scope = durableObjectsTransactionScope?.current();
    while (scope) {
      const session = ownSession(scope);
      if (session) return session;
      scope = scope.parent;
    }
    return undefined;
  };

  const activeSession = (): ActiveSession | undefined =>
    scopedSession() ?? unscoped.session;

  // One command per message keeps concurrent callers on one session from
  // interleaving their exchanges.
  const exchange = (
    session: ActiveSession,
    command: DurableObjectsRelayCommand,
  ): Promise<DurableObjectsRelayMessage> => {
    const result = session.chain.then(() => {
      session.relaySession.send(command);
      return session.relaySession.nextMessage();
    });
    session.chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const expectBegan = (message: DurableObjectsRelayMessage): void => {
    if (message.type !== 'began')
      throw new Error(
        `Expected "began" from the Durable Object, got "${message.type}"`,
      );
  };

  const finish = async <Result>(
    session: ActiveSession,
    closure: () => Promise<Result>,
    detach: () => void,
  ): Promise<Result> => {
    const outcome = await settleClosure(closure);

    let message: DurableObjectsRelayMessage;
    try {
      message = await exchange(session, {
        type: outcome.ok ? 'commit' : 'rollback',
      });
    } finally {
      detach();
    }

    if (!outcome.ok) throw outcome.error;
    if (rolledBack(message))
      throw new Error(message.message ?? 'Transaction rolled back');

    return outcome.value;
  };

  const transaction = async <Result>(
    closure: () => Promise<Result>,
  ): Promise<Result> => {
    const nested = activeSession();
    if (nested) {
      expectBegan(await exchange(nested, { type: 'begin' }));
      return finish(nested, closure, () => undefined);
    }

    const scope = durableObjectsTransactionScope?.current();
    const id = crypto.randomUUID();
    const relaySession = relay.session(id);
    // Not awaited on purpose: while another transaction is open the RPC waits
    // on the input gate, which is how workerd serializes sibling transactions.
    void stub
      .beginTransaction(id)
      .catch((error: unknown) => relaySession.abort(toError(error)));

    // The session is active from this point: a statement issued by the same
    // flow before `began` arrives (a nested-by-counter participant of a shared
    // connection transaction) queues on the chain instead of leaving as a
    // separate event that the input gate would hold until the transaction ends.
    const started = relaySession.nextMessage().then(expectBegan);
    const session: ActiveSession = {
      owner,
      relaySession,
      chain: started.then(
        () => undefined,
        () => undefined,
      ),
    };
    const detach = () => {
      if (scope) scope.sessions?.delete(owner);
      else unscoped.session = undefined;
    };
    if (scope) (scope.sessions ??= new Map()).set(owner, session);
    else unscoped.session = session;

    try {
      await started;
    } catch (error) {
      detach();
      throw error;
    }

    return finish(session, closure, detach);
  };

  const exec = async <Row extends DurableObjectsSqlRow>(
    query: string,
    ...bindings: unknown[]
  ): Promise<DurableObjectsSqlCursor<Row>> => {
    const session = activeSession();

    if (session) {
      const message = await exchange(session, {
        type: 'exec',
        query,
        params: bindings,
      });
      if (message.type === 'error') throw new Error(message.message);
      if (message.type !== 'result')
        throw new Error(
          `Expected "result" from the Durable Object, got "${message.type}"`,
        );

      return cursorOf<Row>(message);
    }

    const result = await stub.exec(query, bindings);
    if (!result.ok) throw new Error(result.message);

    return cursorOf<Row>(result);
  };

  return { sql: { exec }, transaction };
};
