export type AsyncContext<Store> = {
  current: () => Store | undefined;
  run: <Result>(store: Store, handle: () => Promise<Result>) => Promise<Result>;
};

/**
 * Async context backed by Node's `AsyncLocalStorage`.
 *
 * Returns `undefined` outside Node (e.g. inside workerd), where the caller has
 * to fall back to running the handler without a context.
 */
export const createAsyncContext = <Store>():
  AsyncContext<Store> | undefined => {
  if (typeof process === 'undefined') return undefined;

  const asyncHooks = process.getBuiltinModule?.('node:async_hooks');
  if (!asyncHooks) return undefined;

  const context = new asyncHooks.AsyncLocalStorage<Store>();

  return {
    current: () => context.getStore(),
    run: (store, handle) => context.run(store, handle),
  };
};
