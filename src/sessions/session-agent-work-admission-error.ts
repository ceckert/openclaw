import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export const AgentDeletionPendingError = resolveGlobalSingleton(
  Symbol.for("openclaw.agentDeletionPendingError"),
  () => class AgentDeletionPendingError extends Error {},
);
