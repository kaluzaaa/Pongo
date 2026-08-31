import {
  ConnectionError,
  DataError,
  DumboError,
  InsufficientResourcesError,
  InvalidOperationError,
  SystemError,
} from '../../../../core/errors';
import {
  extractEmbeddedSqliteCode,
  isSqliteConstraintMessage,
  mapConstraintError,
  mapSqliteErrorCode,
} from '../../core';

const getErrorMessage = (error: unknown): string | undefined =>
  error instanceof Error ? error.message : undefined;

const asError = (error: unknown): Error | undefined =>
  error instanceof Error ? error : undefined;

/**
 * Maps a Cloudflare D1 error to a typed DumboError.
 *
 * Unlike node-sqlite3, D1 throws **plain `Error` objects** with no `code`
 * property. All error information is embedded in `error.message`, using
 * well-known prefixes from the `workerd` runtime:
 *
 * | Prefix                | Meaning                                      |
 * |-----------------------|----------------------------------------------|
 * | `D1_ERROR:`           | General D1 / SQLite error                    |
 * | `D1_EXEC_ERROR:`      | Error during `.exec()` batch                 |
 * | `D1_TYPE_ERROR:`      | Type mismatch (e.g. `undefined` vs `null`)   |
 * | `D1_COLUMN_NOTFOUND`  | Referenced column does not exist              |
 * | `D1_DUMP_ERROR:`      | Error during database dump                   |
 * | `D1_SESSION_ERROR:`   | Session bookmark / constraint error           |
 *
 * D1 also surfaces platform-level messages (no prefix) for transient errors:
 *   - "Network connection lost."
 *   - "D1 DB is overloaded. Too many requests queued."
 *   - "Memory limit would be exceeded by this operation."
 *   - "Cannot resolve D1 DB due to transient issue on remote node."
 *   - "D1 DB reset because its code was updated."
 *
 * Reference:
 *   - https://developers.cloudflare.com/d1/platform/client-api/
 *   - https://github.com/cloudflare/workerd (src/cloudflare/internal/d1-api.ts)
 *
 * Falls back to a generic DumboError (500) if the error is not a recognized D1 error.
 */
export const mapD1Error = (error: unknown): DumboError => {
  if (DumboError.isInstanceOf<DumboError>(error)) return error;

  const message = getErrorMessage(error);
  if (!message)
    return new DumboError({
      errorCode: 500,
      message: error instanceof Error ? error.message : String(error),
      innerError: asError(error),
    });

  const innerError = asError(error);
  const upper = message.toUpperCase();

  // D1-specific prefixes are checked first because some (e.g. D1_SESSION_ERROR)
  // contain constraint keywords in their message but have different semantics.
  if (upper.startsWith('D1_TYPE_ERROR'))
    return new DataError(message, innerError);

  if (upper.startsWith('D1_COLUMN_NOTFOUND'))
    return new DataError(message, innerError);

  if (upper.startsWith('D1_DUMP_ERROR'))
    return new SystemError(message, innerError);

  if (upper.startsWith('D1_SESSION_ERROR'))
    return new ConnectionError(message, innerError);

  if (isSqliteConstraintMessage(upper)) {
    return mapConstraintError(message, innerError);
  }

  if (
    upper.includes('NETWORK CONNECTION LOST') ||
    upper.includes('CANNOT RESOLVE D1 DB DUE TO TRANSIENT ISSUE') ||
    upper.includes('D1 DB RESET BECAUSE')
  )
    return new ConnectionError(message, innerError);

  if (
    upper.includes('D1 DB IS OVERLOADED') ||
    upper.includes('TOO MANY REQUESTS') ||
    upper.includes('MEMORY LIMIT WOULD BE EXCEEDED')
  )
    return new InsufficientResourcesError(message, innerError);

  if (upper.startsWith('D1_ERROR') || upper.startsWith('D1_EXEC_ERROR')) {
    const embeddedCode = extractEmbeddedSqliteCode(message);
    if (embeddedCode) {
      const mapped = mapSqliteErrorCode(embeddedCode, message, innerError);
      if (mapped) return mapped;
    }

    return new InvalidOperationError(message, innerError);
  }

  const embeddedCode = extractEmbeddedSqliteCode(message);
  if (embeddedCode) {
    const mapped = mapSqliteErrorCode(embeddedCode, message, innerError);
    if (mapped) return mapped;
  }

  return new DumboError({
    errorCode: 500,
    message,
    innerError,
  });
};
