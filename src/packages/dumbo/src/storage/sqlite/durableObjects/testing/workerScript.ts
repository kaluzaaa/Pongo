/**
 * ES module source for the Miniflare worker that backs the Node test harness.
 *
 * It is plain JavaScript on purpose: Miniflare compiles this string inside
 * workerd, so it cannot reference anything from Dumbo.
 *
 * `exec` runs in its own event and therefore autocommits. `beginTransaction`
 * opens `ctx.storage.transaction()` and drives it from Node over the RELAY
 * service binding, because new inbound events are blocked while a transaction
 * is open.
 */
export const durableObjectsTestWorkerScript = `
import { DurableObject } from 'cloudflare:workers';

class RollbackSignal extends Error {
  constructor() {
    super('rollback');
    this.name = 'RollbackSignal';
  }
}

// changes() is read in the same event as the statement, so concurrent Node
// callers cannot interleave between the two.
const execute = (storage, query, params) => {
  const cursor = storage.sql.exec(query, ...params);
  const rows = cursor.toArray();
  const changes = storage.sql.exec('SELECT changes() AS changes').one().changes;
  return {
    rows,
    changes,
    rowsRead: cursor.rowsRead,
    rowsWritten: cursor.rowsWritten,
  };
};

export class DumboDurableObject extends DurableObject {
  exec(query, params = []) {
    try {
      return { ok: true, ...execute(this.ctx.storage, query, params) };
    } catch (error) {
      return { ok: false, message: error.message };
    }
  }

  beginTransaction(sessionId) {
    const relay = async (message) => {
      const response = await this.env.RELAY.fetch('http://relay/' + sessionId, {
        method: 'POST',
        body: JSON.stringify(message),
      });
      return response.json();
    };

    const loop = async () => {
      let message = { type: 'began' };
      for (;;) {
        const command = await relay(message);
        if (command.type === 'exec') {
          try {
            message = {
              type: 'result',
              ...execute(this.ctx.storage, command.query, command.params),
            };
          } catch (error) {
            message = { type: 'error', message: error.message };
          }
        } else if (command.type === 'begin') {
          try {
            await this.ctx.storage.transaction(loop);
            message = { type: 'committed' };
          } catch (error) {
            message = {
              type: 'rolledBack',
              message: error instanceof RollbackSignal ? undefined : error.message,
            };
          }
        } else if (command.type === 'commit') {
          return;
        } else if (command.type === 'rollback') {
          throw new RollbackSignal();
        }
      }
    };

    const outcome = this.ctx.storage.transaction(loop).then(
      () => relay({ type: 'ended', outcome: 'committed' }),
      (error) =>
        relay({
          type: 'ended',
          outcome: 'rolledBack',
          message: error instanceof RollbackSignal ? undefined : error.message,
        }),
    );
    this.ctx.waitUntil(outcome);
    return 'started';
  }
}

export default {
  fetch() {
    return new Response('ok');
  },
};
`;
