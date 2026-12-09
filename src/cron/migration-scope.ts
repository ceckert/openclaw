const CRON_MIGRATION_AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const CRON_MIGRATION_MAX_AGENTS = 256;
export const CRON_MIGRATION_MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;

export function parseCronMigrationScope(ids: unknown): string[] {
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.length > CRON_MIGRATION_MAX_AGENTS ||
    ids.some((id) => typeof id !== "string" || !CRON_MIGRATION_AGENT_ID_PATTERN.test(id))
  ) {
    throw new Error("Cron migration requires an exact nonempty agentIds scope");
  }
  const unique = [...new Set(ids.filter((id): id is string => typeof id === "string"))].toSorted();
  if (unique.length !== ids.length) {
    throw new Error("Cron migration scope contains duplicate agents");
  }
  return unique;
}
