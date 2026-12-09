import type { EngineConnection } from "../../infra/sql-connection.js";
import { sessionEntryCaches } from "./session-accessor.sqlite-entry-cache-state.js";

export function readCommittedSessionEntryCache(database: EngineConnection) {
  return sessionEntryCaches.get(database)?.entries;
}
