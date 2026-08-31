import type { JSONSerializer } from '../../../../core';
import {
  executeInNestedTransaction,
  InvalidOperationError,
  sqlExecutor,
  transactionNestingCounter,
  type DatabaseTransaction,
  type DatabaseTransactionOptions,
} from '../../../../core';
import {
  DurableObjectsDriverType,
  type DurableObjectsClient,
  type DurableObjectsConnection,
} from '../connections';
import { durableObjectsSQLExecutor } from '../execute';

export type DurableObjectsTransaction = DatabaseTransaction<
  DurableObjectsConnection,
  DurableObjectsTransactionOptions
>;

export type DurableObjectsTransactionOptions = DatabaseTransactionOptions & {
  mode?: DurableObjectsTransactionMode;
};

export type DurableObjectsTransactionMode = 'non_atomic' | 'strict';

export class DurableObjectsTransactionNotSupportedError extends Error {
  constructor() {
    super(
      'Durable Objects storage does not support SQL transactions (BEGIN/COMMIT/ROLLBACK/SAVEPOINT). ' +
        'Use { mode: "non_atomic" } to opt-in to no-op transaction semantics, or use ' +
        'connection.execute.batchCommand() for multi-statement execution.',
    );
    this.name = 'DurableObjectsTransactionNotSupportedError';
  }
}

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
    const transactionCounter = transactionNestingCounter();

    const allowNestedTransactions =
      options?.allowNestedTransactions ??
      defaultOptions?.allowNestedTransactions;

    const mode = options?.mode ?? defaultOptions?.mode;

    let client: DurableObjectsClient | null = null;
    let activeClient: DurableObjectsClient | null = null;

    const getDatabaseClient = async () => {
      if (client) return Promise.resolve(client);

      client = await getClient;
      return client;
    };

    const transaction: DurableObjectsTransaction = {
      connection: connection(),
      driverType: DurableObjectsDriverType,
      begin: async function () {
        if (mode !== 'non_atomic') {
          throw new DurableObjectsTransactionNotSupportedError();
        }

        const client = await getDatabaseClient();

        if (allowNestedTransactions) {
          if (transactionCounter.level >= 1) {
            transactionCounter.increment();
            return;
          }

          transactionCounter.increment();
        }

        activeClient = client;
      },
      commit: async function () {
        const client = await getDatabaseClient();

        if (allowNestedTransactions && transactionCounter.level > 1) {
          transactionCounter.decrement();
          return;
        }

        try {
          if (allowNestedTransactions) transactionCounter.reset();
          activeClient = null;
        } finally {
          if (options?.close) await options?.close(client);
        }
      },
      rollback: async function (error?: unknown) {
        const client = await getDatabaseClient();

        if (allowNestedTransactions && transactionCounter.level > 1) {
          transactionCounter.decrement();
          return;
        }

        try {
          activeClient = null;
        } finally {
          if (options?.close) await options?.close(client, error);
        }
      },
      execute: sqlExecutor(durableObjectsSQLExecutor(), {
        connect: () => {
          if (!activeClient) {
            throw new InvalidOperationError(
              'Transaction has not been started. Call begin() first.',
            );
          }
          return Promise.resolve(activeClient);
        },
      }),
      withTransaction: (handle, options) =>
        executeInNestedTransaction(transaction, handle, options),
      _transactionOptions: options ?? {},
    };

    return transaction;
  };
