import { DumboError } from '../../../../core/errors';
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
 * Maps a Cloudflare Durable Objects SQLite error to a typed DumboError.
 *
 * Like D1, the Durable Objects storage API throws **plain `Error` objects**
 * with no `code` property. Unlike D1, there is no `D1_*` prefix and no
 * platform-level transient message: the SQLite result code is appended as a
 * message **suffix**, optionally with the extended code in parentheses.
 *
 * Real shapes captured from `workerd`:
 *
 * | Message                                                                                  | Mapped to                          |
 * |------------------------------------------------------------------------------------------|------------------------------------|
 * | `UNIQUE constraint failed: users.name: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)` | UniqueConstraintError         |
 * | `NOT NULL constraint failed: users.name: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_NOTNULL)` | NotNullViolationError      |
 * | `CHECK constraint failed: age >= 0: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_CHECK)` | CheckViolationError               |
 * | `FOREIGN KEY constraint failed: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_FOREIGNKEY)` | ForeignKeyViolationError         |
 * | `near "SELECTT": syntax error at offset 0: SQLITE_ERROR`                                  | InvalidOperationError              |
 *
 * The constraint keyword check runs before the code extraction, because the
 * constraint subtype lives in the message text, not in the primary code.
 * `extractEmbeddedSqliteCode` matches `SQLITE_CONSTRAINT` before the extended
 * suffix, so an extended code still resolves to its primary code.
 *
 * Reference:
 *   - https://developers.cloudflare.com/durable-objects/api/storage-api/
 *   - https://www.sqlite.org/rescode.html
 *
 * Falls back to a generic DumboError (500) if the error is not a recognized SQLite error.
 */
export const mapDurableObjectsError = (error: unknown): DumboError => {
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

  if (isSqliteConstraintMessage(upper)) {
    return mapConstraintError(message, innerError);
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
