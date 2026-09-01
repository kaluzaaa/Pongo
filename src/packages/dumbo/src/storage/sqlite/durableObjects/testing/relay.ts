import type { DurableObjectsSqlRow } from '../connections/durableObjectsStorage';

/** Messages the Durable Object posts to Node. */
export type DurableObjectsRelayMessage =
  | { type: 'began' }
  | {
      type: 'result';
      rows: DurableObjectsSqlRow[];
      changes: number;
      rowsRead: number;
      rowsWritten: number;
    }
  | { type: 'error'; message: string }
  | { type: 'committed' }
  | { type: 'rolledBack'; message?: string | undefined }
  | {
      type: 'ended';
      outcome: 'committed' | 'rolledBack';
      message?: string | undefined;
    };

/** Commands Node sends back as the response to a message. */
export type DurableObjectsRelayCommand =
  | { type: 'exec'; query: string; params: unknown[] }
  | { type: 'begin' }
  | { type: 'commit' }
  | { type: 'rollback' };

export type DurableObjectsRelaySession = {
  nextMessage: () => Promise<DurableObjectsRelayMessage>;
  send: (command: DurableObjectsRelayCommand) => void;
  abort: (error: Error) => void;
};

export type DurableObjectsStorageRelay = {
  /** Miniflare `serviceBindings` handler. */
  handler: (request: Request) => Promise<Response>;
  session: (id: string) => DurableObjectsRelaySession;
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

type RelaySessionState = {
  messages: DurableObjectsRelayMessage[];
  messageWaiters: Deferred<DurableObjectsRelayMessage>[];
  commands: DurableObjectsRelayCommand[];
  commandWaiters: Deferred<DurableObjectsRelayCommand>[];
  failure: Error | undefined;
};

const jsonResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json' },
  });

/**
 * Bridges the transaction loop running inside the Durable Object with Node.
 *
 * The Durable Object POSTs one message per step and the response carries the
 * next command, so the exchange strictly alternates per session.
 */
export const durableObjectsStorageRelay = (): DurableObjectsStorageRelay => {
  const sessions = new Map<string, RelaySessionState>();

  const stateOf = (id: string): RelaySessionState => {
    const existing = sessions.get(id);
    if (existing) return existing;

    const created: RelaySessionState = {
      messages: [],
      messageWaiters: [],
      commands: [],
      commandWaiters: [],
      failure: undefined,
    };
    sessions.set(id, created);
    return created;
  };

  const pushMessage = (
    state: RelaySessionState,
    message: DurableObjectsRelayMessage,
  ): void => {
    const waiter = state.messageWaiters.shift();
    if (waiter) waiter.resolve(message);
    else state.messages.push(message);
  };

  const nextCommand = (
    state: RelaySessionState,
  ): Promise<DurableObjectsRelayCommand> => {
    if (state.failure) return Promise.reject(state.failure);

    const queued = state.commands.shift();
    if (queued) return Promise.resolve(queued);

    const waiter = deferred<DurableObjectsRelayCommand>();
    state.commandWaiters.push(waiter);
    return waiter.promise;
  };

  return {
    handler: async (request) => {
      const id = new URL(request.url).pathname.slice(1);
      const state = stateOf(id);
      const message = (await request.json()) as DurableObjectsRelayMessage;

      pushMessage(state, message);

      if (message.type === 'ended') {
        // The Node side already holds the state object; drop the registry entry.
        sessions.delete(id);
        return jsonResponse({ type: 'ack' });
      }

      return jsonResponse(await nextCommand(state));
    },
    session: (id) => {
      const state = stateOf(id);

      return {
        nextMessage: () => {
          if (state.failure) return Promise.reject(state.failure);

          const queued = state.messages.shift();
          if (queued) return Promise.resolve(queued);

          const waiter = deferred<DurableObjectsRelayMessage>();
          state.messageWaiters.push(waiter);
          return waiter.promise;
        },
        send: (command) => {
          const waiter = state.commandWaiters.shift();
          if (waiter) waiter.resolve(command);
          else state.commands.push(command);
        },
        abort: (error) => {
          state.failure = error;
          sessions.delete(id);
          for (const waiter of state.messageWaiters.splice(0))
            waiter.reject(error);
          for (const waiter of state.commandWaiters.splice(0))
            waiter.reject(error);
        },
      };
    },
  };
};
