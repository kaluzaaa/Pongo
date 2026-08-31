import { describe, it } from 'vitest';
import { JSONSerializer } from '../../../core';
import { assertRejectsDumboError } from '../../../core/errors/errorAssertions';
import type {
  DurableObjectsClient,
  DurableObjectsConnection,
} from './connections';
import { durableObjectsPool } from './pool';
import { durableObjectsTransaction } from './transactions';

describe('Durable Objects errors', () => {
  it('reports a pool without SQL storage or connection as an InvalidOperationError', async () => {
    const pool = durableObjectsPool({});

    await assertRejectsDumboError(() => pool.connection(), {
      errorType: 'InvalidOperationError',
      errorCode: 400,
      message: 'Durable Objects SQL storage or connection is required',
    });
  });

  it('reports executing before begin() as an InvalidOperationError', async () => {
    const client = {} as DurableObjectsClient;

    const transaction = durableObjectsTransaction(
      () => ({}) as DurableObjectsConnection,
      JSONSerializer.from({}),
    )(Promise.resolve(client), {
      close: () => Promise.resolve(),
      mode: 'non_atomic',
    });

    await assertRejectsDumboError(
      () => transaction.execute.query({} as never),
      {
        errorType: 'InvalidOperationError',
        errorCode: 400,
        message: 'Transaction has not been started. Call begin() first.',
      },
    );
  });
});
