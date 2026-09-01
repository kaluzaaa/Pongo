import type { JSONSerializer } from '../../../../core';
import {
  databaseTransaction,
  executeInNestedTransaction,
  InvalidOperationError,
  sqlExecutor,
  type DatabaseTransaction,
  type DatabaseTransactionOptions,
} from '../../../../core';
import { DumboError } from '../../../../core/errors';
import { sqliteSQLExecutor } from '../../core';
import {
  DurableObjectsDriverType,
  type DurableObjectsClient,
  type DurableObjectsConnection,
  type DurableObjectsStorage,
} from '../connections';
import { mapDurableObjectsError } from '../errors/errorMapper';

export type DurableObjectsTransaction = DatabaseTransaction<
  DurableObjectsConnection,
  DurableObjectsTransactionOptions
>;

export type DurableObjectsTransactionOptions = DatabaseTransactionOptions & {
  useSavepoints?: boolean;
};

type Deferred<Value> = {
  promise: Promise<Value>;
  resolve: (value: Value) => void;
  reject: (error: Error) => void;
};

const deferred = <Value>(): Deferred<Value> => {
  let resolve: (value: Value) => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const promise = new Promise<Value>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
};

/**
 * Internal signal that ends an open `storage.transaction()` closure with a
 * rollback. It never leaves the bridge.
 */
class DurableObjectsRollbackSignal extends DumboError {
  constructor() {
    super({
      errorCode: 500,
      errorType: 'DurableObjectsRollbackSignal',
      message: 'Durable Objects transaction rolled back',
    });
    this.name = 'DurableObjectsRollbackSignal';

    Object.setPrototypeOf(this, DurableObjectsRollbackSignal.prototype);
  }
}

type OpenTransaction = { finished: Deferred<void>; done: Promise<void> };

/**
 * Opens a `storage.transaction()` closure and returns once the closure runs.
 *
 * workerd owns `BEGIN`: the transaction lives as long as the closure, so the
 * closure parks on a deferred that `close` settles.
 */
const open = async (
  storage: DurableObjectsStorage,
): Promise<OpenTransaction> => {
  const started = deferred<void>();
  const finished = deferred<void>();

  const done = storage.transaction(async () => {
    started.resolve();
    await finished.promise;
  });

  // A rejection before the closure ran (object reset, storage failure) must not
  // hang begin(); once started resolved this is a no-op.
  done.catch((error: unknown) =>
    started.reject(error instanceof Error ? error : new DumboError(500)),
  );

  await started.promise; // the caller now runs inside the transaction

  return { finished, done };
};

const close = async (
  { finished, done }: OpenTransaction,
  rollback: boolean,
): Promise<void> => {
  if (!rollback) {
    finished.resolve();
    await done; // commit; rethrows workerd commit errors
    return;
  }

  finished.reject(new DurableObjectsRollbackSignal());
  try {
    await done;
  } catch (error) {
    if (!(error instanceof DurableObjectsRollbackSignal)) throw error;
  }
};

export const durableObjectsTransaction =
  (
    connection: () => DurableObjectsConnection,
    serializer: JSONSerializer,
    defaultOptions?: DurableObjectsTransactionOptions,
  ) =>
  (
    getClient: Promise<DurableObjectsClient>,
    options?: {
      close: (client: DurableObjectsClient, error?: unknown) => Promise<void>;
    } & DurableObjectsTransactionOptions,
  ): DurableObjectsTransaction => {
    const allowNestedTransactions =
      options?.allowNestedTransactions ??
      defaultOptions?.allowNestedTransactions ??
      false;

    const useSavepoints =
      options?.useSavepoints ?? defaultOptions?.useSavepoints ?? false;

    // Savepoints are nested `storage.transaction()` closures, so the bridge
    // keeps the open ones on a stack: the innermost one settles first.
    const stack: OpenTransaction[] = [];

    // Storage failures (object reset, storage timeout) come out of
    // `storage.transaction()` as plain Errors; map them like statement errors.
    const mapped = async <Result>(
      operation: () => Promise<Result>,
    ): Promise<Result> => {
      try {
        return await operation();
      } catch (error) {
        throw mapDurableObjectsError(error);
      }
    };

    const tx = databaseTransaction(
      {
        begin: async () => {
          const client = await getClient;
          try {
            stack.push(await mapped(() => open(client.storage)));
          } catch (error) {
            if (options?.close) await options.close(client, error);
            throw error;
          }
        },
        commit: async () => {
          const client = await getClient;
          const top = stack.pop();
          try {
            if (top) await mapped(() => close(top, false));
          } finally {
            if (options?.close) await options.close(client);
          }
        },
        rollback: async (error?: unknown) => {
          const client = await getClient;
          const top = stack.pop();
          try {
            if (top) await mapped(() => close(top, true));
          } finally {
            if (options?.close) await options.close(client, error);
          }
        },
        savepoint: async () => {
          const client = await getClient;
          stack.push(await mapped(() => open(client.storage)));
        },
        releaseSavepoint: async () => {
          const top = stack.pop();
          if (top) await mapped(() => close(top, false));
        },
        rollbackToSavepoint: async () => {
          const top = stack.pop();
          if (top) await mapped(() => close(top, true));
        },
      },
      { allowNestedTransactions, useSavepoints },
    );

    const transaction: DurableObjectsTransaction = {
      connection: connection(),
      driverType: DurableObjectsDriverType,
      begin: tx.begin,
      commit: tx.commit,
      rollback: tx.rollback,
      execute: sqlExecutor(
        sqliteSQLExecutor(
          DurableObjectsDriverType,
          serializer,
          undefined,
          mapDurableObjectsError,
        ),
        {
          connect: () => {
            if (stack.length === 0) {
              throw new InvalidOperationError(
                'Transaction has not been started. Call begin() first.',
              );
            }
            return getClient;
          },
        },
      ),
      withTransaction: (handle, transactionOptions) =>
        executeInNestedTransaction(transaction, handle, transactionOptions),
      _transactionOptions: {
        ...options,
        allowNestedTransactions,
      },
    };

    return transaction;
  };
