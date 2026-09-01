import { createAsyncContext, type AsyncContext } from '../../core';

/**
 * Marks the async flow of one pool-level transaction.
 *
 * The driver only publishes the scope; workerd tracks critical sections
 * natively, so nothing reads `session` in production. The Node test harness
 * stores its relay session there to tell "inside this transaction" from
 * "another event".
 */
export type DurableObjectsTransactionScope = {
  parent?: DurableObjectsTransactionScope | undefined;
  session?: object | undefined;
};

/**
 * `undefined` outside Node (inside workerd), where the driver skips the scope.
 */
export const durableObjectsTransactionScope:
  AsyncContext<DurableObjectsTransactionScope> | undefined =
  createAsyncContext<DurableObjectsTransactionScope>();
