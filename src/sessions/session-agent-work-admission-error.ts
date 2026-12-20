import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const SharedAgentDeletionPendingError = resolveGlobalSingleton(
  Symbol.for("openclaw.agentDeletionPendingError"),
  () => class AgentDeletionPendingError extends Error {},
);

export type AgentDeletionPendingError = InstanceType<typeof SharedAgentDeletionPendingError>;
export { SharedAgentDeletionPendingError as AgentDeletionPendingError };
