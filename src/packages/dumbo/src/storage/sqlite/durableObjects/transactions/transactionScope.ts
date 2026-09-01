import { createAsyncContext, type AsyncContext } from '../../core';

/**
 * Marks the async flow of one pool-level transaction.
 *
 * The driver only publishes the scope; workerd tracks critical sections
 * natively, so nothing reads `sessions` in production. The Node test harness
 * stores its relay sessions there, one per storage proxy, to tell "inside this
 * transaction" from "another event".
 */
export type DurableObjectsTransactionScope = {
  parent?: DurableObjectsTransactionScope | undefined;
  sessions?: Map<object, object> | undefined;
};

/**
 * `undefined` outside Node (inside workerd), where the driver skips the scope.
 */
export const durableObjectsTransactionScope:
  AsyncContext<DurableObjectsTransactionScope> | undefined =
  createAsyncContext<DurableObjectsTransactionScope>();
