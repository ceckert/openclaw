import {
  beginPostgresReadOnlyTransaction,
  runPostgresReadSnapshotSync,
} from "../postgres-sync/transaction.js";
import { isPostgresSqlConnection, type EngineConnection } from "../sql-connection.js";
import { runSqliteReadSnapshotSync, type SqliteTransactionOptions } from "../sqlite-transaction.js";
import { beginEngineStoreReadSnapshot } from "./adapters.js";

export function runOwnedReadSnapshotSync<T>(
  db: EngineConnection,
  operation: () => T,
  options?: SqliteTransactionOptions & { shouldCommit?: (result: T) => boolean },
): T {
  if (isPostgresSqlConnection(db) && !db.isTransaction) {
    return runPostgresReadSnapshotSync(db, operation, options);
  }
  return runSqliteReadSnapshotSync(db, operation, options);
}

export function beginOwnedReadSnapshot(db: EngineConnection) {
  if (isPostgresSqlConnection(db)) {
    return { close: beginPostgresReadOnlyTransaction(db) };
  }
  return beginEngineStoreReadSnapshot(db);
}
