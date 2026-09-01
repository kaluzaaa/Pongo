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

const cursorOf = <Row extends DurableObjectsSqlRow>(
  rows: DurableObjectsSqlRow[],
  rowsRead: number,
  rowsWritten: number,
): DurableObjectsSqlCursor<Row> & {
  rowsRead: number;
  rowsWritten: number;
} => ({
  toArray: () => rows as Row[],
  one: () => {
    if (rows.length !== 1)
      throw new Error(`Expected exactly one row, got ${rows.length}`);
    return rows[0] as Row;
  },
  rowsRead,
  rowsWritten,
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
  const unscoped: { session: ActiveSession | undefined } = {
    session: undefined,
  };

  const scopeWithSession = (): DurableObjectsTransactionScope | undefined => {
    let scope = durableObjectsTransactionScope?.current();
    while (scope) {
      if (scope.session) return scope;
      scope = scope.parent;
    }
    return undefined;
  };

  const activeSession = (): ActiveSession | undefined =>
    (scopeWithSession()?.session as ActiveSession | undefined) ??
    unscoped.session;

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

    expectBegan(await relaySession.nextMessage());

    const session: ActiveSession = { relaySession, chain: Promise.resolve() };
    if (scope) scope.session = session;
    else unscoped.session = session;

    return finish(session, closure, () => {
      if (scope) scope.session = undefined;
      else unscoped.session = undefined;
    });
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

      return cursorOf<Row>(message.rows, message.rowsRead, message.rowsWritten);
    }

    const result = await stub.exec(query, bindings);
    if (!result.ok) throw new Error(result.message);

    return cursorOf<Row>(result.rows, result.rowsRead, result.rowsWritten);
  };

  return { sql: { exec }, transaction };
};
