import path from "node:path";
import type { AgentsDeleteResult } from "../../../packages/gateway-protocol/src/schema/agents-models-skills.js";
import {
  finishAgentDeleteDatabases,
  isPathOwnedBySurvivingAgent,
  prepareAgentDeleteDatabases,
  readAgentDeleteDatabaseRegistry,
  resolveSurvivingDatabaseFilePaths,
  retireAgentDeleteRuntime,
} from "../../agents/agent-delete-databases.js";
import {
  normalizeAgentDirRegistryPath,
  resolveRegisteredAgentIdForDir,
  unregisterResolvedAgentDir,
} from "../../agents/agent-dir-registry.js";
import {
  AgentDeletionAuthorityRollbackError,
  AgentDeletionCommitUncertainError,
} from "../../agents/agent-lifecycle-registry.js";
import {
  prepareLegacyWorkspaceStateReset,
  removeLegacyWorkspaceStateForReset,
} from "../../agents/workspace-legacy-state.js";
import {
  deleteWorkspaceState,
  prepareWorkspaceStateDeletion,
} from "../../agents/workspace-state-store.js";
import {
  readConfigFileSnapshotForWrite,
  withConfigMutationExclusive,
} from "../../config/config.js";
import type { ConfigWriteOptions } from "../../config/io.js";
import { getRuntimeConfigWriteApplication } from "../../config/runtime-write-application.js";
import { purgeAgentSessionStoreEntries } from "../../config/sessions.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { collectNestedErrorCandidates } from "../../infra/error-graph-internal.js";
import { formatErrorMessage, isMissingPathError } from "../../infra/errors.js";
import { withAgentExecApprovalsRemoved } from "../../infra/exec-approvals.js";
import { isPathInside } from "../../infra/path-guards.js";
import { retryAsync, type RetryOptions } from "../../infra/retry.js";
import {
  hasSqliteWorkerOutcomeUnknown,
  isSqliteWorkerError,
} from "../../infra/sqlite-worker-error.js";
import { WorkerTaskError } from "../../infra/worker-task-pool.js";
import { withPluginLifecycleLeaseAsync } from "../../plugins/plugin-lifecycle-lease.js";
import type { AgentDeletionJournalCleanupPath } from "../../state/agent-deletion-journal.js";
import { deleteAgentConfigEntry, isConfiguredAgent } from "./agents-config-mutations.js";
import {
  AgentCleanupIdentityMismatchError,
  cleanupFailure,
  cleanupPathCovers,
  prepareAgentDeleteCleanupPaths,
  removeAgentPath,
  statAgentCleanupPath,
  type AgentDeleteCleanupPath,
} from "./agents-delete-filesystem.js";
import {
  prepareAgentRemovalDatabasePlan,
  withPreparedAgentRemoval,
  type AgentRemovalOptions,
} from "./agents-removal-prepare.js";
import type { GatewayRequestContext } from "./types.js";

type AgentDeleteRemovedPath = NonNullable<AgentsDeleteResult["removed"]>[number];
type AgentDeleteFailedPath = NonNullable<AgentsDeleteResult["failed"]>[number];

function withAgentDeletionCommit<T>(run: (config: OpenClawConfig) => Promise<T>): Promise<T> {
  // Removing the last agent that selects a plugin can reload it. Keep its deletion
  // hooks live through cleanup, taking the locks in the same order as plugin management.
  return withPluginLifecycleLeaseAsync({ processBound: true }, () =>
    withConfigMutationExclusive(run),
  );
}

/** RPC and restart recovery share the exact journal, retirement, and filesystem owner. */
export async function deleteGatewayAgent(
  agentId: string,
  requestedDeleteFiles: boolean,
  context: GatewayRequestContext,
  options: {
    recoveryOperationId?: string;
    writeOptions?: ConfigWriteOptions;
    detach?: boolean;
  } = {},
): Promise<AgentsDeleteResult> {
  // Post-commit ownership reads retry in place, sharing the whole request's retry budget.
  let retriesLeft = 2;
  const retry: RetryOptions = {
    attempts: retriesLeft + 1,
    minDelayMs: 100,
    maxDelayMs: 200,
    jitter: 0,
    shouldRetry: (error) =>
      retriesLeft > 0 &&
      !hasSqliteWorkerOutcomeUnknown(error) &&
      (isSqliteWorkerError(error, "overloaded") ||
        (error instanceof WorkerTaskError && error.code === "overloaded")),
    onRetry: () => {
      retriesLeft--;
    },
  };
  // Each attempt releases its lease; retain only the journal identity it actually acquired.
  const attemptOptions = { ...options, retry };
  const reportFailure = (reason: string) =>
    context.logGateway.warn(
      `Agent ${agentId} deletion failed: ${reason}. Resolve the reported failure, then retry agents.delete. Pending cleanup resumes after Gateway restart.`,
    );
  try {
    const result = await retryAsync(
      () => deleteGatewayAgentAttempt(agentId, requestedDeleteFiles, context, attemptOptions),
      retry,
    );
    if (result.purgeFailed || result.failed?.length) {
      reportFailure(
        [
          ...(result.purgeFailed ? ["session-store cleanup failed"] : []),
          ...(result.failed?.map(({ path: file, reason }) => `${file}: ${reason}`) ?? []),
        ].join("; "),
      );
    }
    return result;
  } catch (error) {
    const causes = collectNestedErrorCandidates(error).filter(
      (cause) => !(cause instanceof AggregateError),
    );
    reportFailure(
      [
        ...new Set(
          causes.map((cause) =>
            cause instanceof Error ? cause.message : formatErrorMessage(cause),
          ),
        ),
      ].join("; ") || formatErrorMessage(error),
    );
    throw error;
  }
}

async function deleteGatewayAgentAttempt(
  agentId: string,
  requestedDeleteFiles: boolean,
  context: GatewayRequestContext,
  options: AgentRemovalOptions & { retry: RetryOptions },
): Promise<AgentsDeleteResult> {
  const result = await withPreparedAgentRemoval<AgentsDeleteResult>(
    agentId,
    requestedDeleteFiles,
    context,
    options,
    async ({ deletion, existing }) => {
      const journal = deletion.entry;
      const { writeOptions } = options;
      return await withAgentDeletionCommit(async (lockedConfig) => {
        const assertCleanupCurrent = () => retryAsync(deletion.assertCurrentAsync, options.retry);
        const configured = isConfiguredAgent(lockedConfig, agentId);
        const deleteFiles = journal.deleteFiles;
        const detaching = journal.phase === "detach-retiring";
        let rosterCommitted = !configured;
        let committed: Awaited<ReturnType<typeof deleteAgentConfigEntry>> | undefined;
        let databasePlan: Awaited<ReturnType<typeof prepareAgentDeleteDatabases>> | undefined;
        try {
          databasePlan = await prepareAgentRemovalDatabasePlan(lockedConfig, deletion);
          if (deleteFiles) {
            const fencedSourcePaths = new Set(
              journal.cleanupPaths.flatMap((cleanupPath) =>
                cleanupPath.sourcePaths.map((sourcePath) => path.resolve(sourcePath)),
              ),
            );
            const unfencedSourcePaths = [
              journal.workspaceDir,
              journal.agentDir,
              journal.sessionsDir,
              ...journal.databasePaths,
            ].filter((sourcePath) => !fencedSourcePaths.has(path.resolve(sourcePath)));
            if (unfencedSourcePaths.length > 0) {
              const unfencedSourcePathSet = new Set(
                unfencedSourcePaths.map((sourcePath) => path.resolve(sourcePath)),
              );
              const cleanupPlan = await prepareAgentDeleteCleanupPaths(
                unfencedSourcePaths,
                journal.cleanupPaths,
              );
              const unresolvedPath = cleanupPlan.find(
                (cleanupPath) =>
                  cleanupPath.preparationError !== undefined &&
                  cleanupPath.sourcePaths.some((sourcePath) =>
                    unfencedSourcePathSet.has(path.resolve(sourcePath)),
                  ),
              );
              if (unresolvedPath) {
                throw unresolvedPath.preparationError;
              }
              await deletion.fenceCleanupPaths(
                cleanupPlan.map((cleanupPath) => {
                  const journalPath: AgentDeletionJournalCleanupPath = {
                    path: cleanupPath.path,
                    canonicalPath: cleanupPath.trashPath,
                    parentPath: cleanupPath.parentPath,
                    kind: cleanupPath.kind,
                    sourcePaths: cleanupPath.sourcePaths,
                    dev: cleanupPath.preparedIdentity?.dev ?? null,
                    ino: cleanupPath.preparedIdentity?.ino ?? null,
                    coversDescendants: cleanupPath.trashCoversDescendants,
                    done: cleanupPath.done,
                  };
                  if (cleanupPath.note) {
                    journalPath.note = cleanupPath.note;
                  }
                  return journalPath;
                }),
              );
            }
          }
          const commitRoster = () =>
            withAgentExecApprovalsRemoved(
              agentId,
              async () => {
                await deletion.assertCurrentAsync();
                try {
                  committed = await deleteAgentConfigEntry({
                    agentId,
                    allowMissing: !configured,
                    assertCurrent: deletion.assertCurrentFinal,
                    assertCurrentAsync: deletion.assertCurrentAsync,
                    writeOptions,
                  });
                } catch (error) {
                  try {
                    const persisted = await readConfigFileSnapshotForWrite();
                    if (!isConfiguredAgent(persisted.snapshot.sourceConfig, agentId)) {
                      rosterCommitted = true;
                      throw new AgentDeletionCommitUncertainError(error);
                    }
                  } catch (readError) {
                    if (readError instanceof AgentDeletionCommitUncertainError) {
                      throw readError;
                    }
                    throw new AgentDeletionCommitUncertainError(error);
                  }
                  throw error;
                }
                if (configured && !committed.result) {
                  rosterCommitted = !isConfiguredAgent(committed.nextConfig, agentId);
                  const missingResultError = new Error(
                    "agent delete config mutation did not return its target",
                  );
                  if (rosterCommitted) {
                    throw new AgentDeletionCommitUncertainError(missingResultError);
                  }
                  throw missingResultError;
                }
                rosterCommitted = true;
              },
              deletion,
            );
          if (detaching) {
            await commitRoster();
          } else {
            await context.cron.removeAgentJobsTransactional(agentId, commitRoster);
          }
          await assertCleanupCurrent();
        } catch (error) {
          let canReleaseFence =
            !rosterCommitted &&
            !existing &&
            !(error instanceof AgentDeletionAuthorityRollbackError) &&
            !(error instanceof AgentDeletionCommitUncertainError);
          if (canReleaseFence) {
            try {
              const persisted = await readConfigFileSnapshotForWrite();
              canReleaseFence = isConfiguredAgent(persisted.snapshot.sourceConfig, agentId);
            } catch {
              canReleaseFence = false;
            }
          }
          if (canReleaseFence) {
            await deletion.rollback();
            options.recoveryOperationId = undefined;
          }
          throw error;
        }

        await retireAgentDeleteRuntime(
          { entry: journal, assertCurrentAsync: assertCleanupCurrent },
          databasePlan?.agentDirs ?? [journal.agentDir],
        );

        const deleteResult = committed?.result ?? {
          agentDir: journal.agentDir,
          workspaceDir: journal.workspaceDir,
          sessionsDir: journal.sessionsDir,
          removedBindings: 0,
        };
        const nextConfig = committed?.nextConfig ?? lockedConfig;

        // A journaled path is trash-eligible only while registry ownership still points at the
        // deleted agent; recovery must not consume a path claimed by a surviving agent.
        const agentDirRegistryPath = normalizeAgentDirRegistryPath(deleteResult.agentDir);
        const failed: AgentDeleteFailedPath[] = [];
        const purgeFailed = detaching
          ? false
          : await purgeAgentSessionStoreEntries(lockedConfig, agentId, {
              runDatabaseCleanup: deletion.runDatabaseCleanup,
              onFailure: (failure) => failed.push(failure),
            });
        await deletion.assertCurrentAsync();
        const { closeDeletedAgentDatabases } =
          await import("../../state/openclaw-agent-db-readers.js");
        const readerPaths = databasePlan?.readerPaths ?? [];
        await closeDeletedAgentDatabases(agentId, readerPaths, deletion);

        const removed: AgentDeleteRemovedPath[] = [];

        if (deleteFiles && !purgeFailed) {
          const survivingDatabaseFilePaths = resolveSurvivingDatabaseFilePaths(
            await readAgentDeleteDatabaseRegistry(),
            agentId,
          );
          const unclaimedBySurvivor = (pathname: string) =>
            !isPathOwnedBySurvivingAgent(nextConfig, agentId, pathname, survivingDatabaseFilePaths);
          const workspaceTrashEligible = unclaimedBySurvivor(deleteResult.workspaceDir);
          // The config mutation lock and durable journal fence block new roster and database
          // claims across this final ownership recheck and the filesystem cleanup below.
          const agentDirTrashEligible =
            resolveRegisteredAgentIdForDir(deleteResult.agentDir) === agentId &&
            unclaimedBySurvivor(deleteResult.agentDir);
          const sessionsDirTrashEligible = unclaimedBySurvivor(deleteResult.sessionsDir);
          const databaseFilePaths = [
            ...(agentDirTrashEligible
              ? (databasePlan?.relocatedFileGroups ?? [])
              : (databasePlan?.fileGroups ?? [])
            ).flat(),
            ...journal.databasePaths,
          ].filter(unclaimedBySurvivor);
          const eligibleSourcePaths = new Set(
            [
              ...(workspaceTrashEligible ? [deleteResult.workspaceDir] : []),
              ...(agentDirTrashEligible ? [deleteResult.agentDir] : []),
              ...(sessionsDirTrashEligible ? [deleteResult.sessionsDir] : []),
              ...databaseFilePaths,
            ].map((sourcePath) => path.resolve(sourcePath)),
          );
          const cleanupPaths = (
            await prepareAgentDeleteCleanupPaths([], journal.cleanupPaths)
          ).filter(
            (cleanupPath) =>
              cleanupPath.sourcePaths.some((sourcePath) => eligibleSourcePaths.has(sourcePath)) &&
              (agentDirTrashEligible ||
                !cleanupPathCovers(cleanupPath, deleteResult.agentDir, agentDirRegistryPath)),
          );
          const workspaceCanonicalPath = normalizeAgentDirRegistryPath(deleteResult.workspaceDir);
          const workspaceCleanupPaths = cleanupPaths.filter((cleanupPath) =>
            cleanupPathCovers(cleanupPath, deleteResult.workspaceDir, workspaceCanonicalPath),
          );
          const legacyPlan =
            workspaceCleanupPaths.length > 0
              ? await prepareLegacyWorkspaceStateReset(deleteResult.workspaceDir)
              : undefined;
          const statePlan =
            workspaceCleanupPaths.length > 0
              ? await prepareWorkspaceStateDeletion(deleteResult.workspaceDir)
              : undefined;
          const markCleanupPathDone = async (
            cleanupPath: AgentDeleteCleanupPath,
            note?: string,
          ) => {
            const canonicalPath = path.resolve(cleanupPath.trashPath);
            await deletion.fenceCleanupPaths(
              journal.cleanupPaths.map((entry) => {
                if (
                  path.resolve(entry.canonicalPath) !== canonicalPath ||
                  entry.kind !== cleanupPath.kind
                ) {
                  return entry;
                }
                const updated = Object.assign({}, entry, {
                  done: true,
                  dev: cleanupPath.preparedIdentity?.dev ?? null,
                  ino: cleanupPath.preparedIdentity?.ino ?? null,
                });
                if (note) {
                  updated.note = note;
                }
                return updated;
              }),
            );
            cleanupPath.done = true;
            cleanupPath.note = note;
          };
          const protectedCleanupPaths: Array<{
            cleanupPath: AgentDeleteCleanupPath;
            protectAliases: boolean;
            terminal: boolean;
            note?: string;
          }> = [];
          for (const cleanupPath of cleanupPaths) {
            await deletion.assertCurrentAsync();
            if (cleanupPath.done) {
              let replacementPresent = true;
              let note =
                cleanupPath.note ?? "completed cleanup path is occupied; replacement preserved";
              try {
                await statAgentCleanupPath(cleanupPath);
              } catch (error) {
                if (isMissingPathError(error)) {
                  replacementPresent = false;
                } else if (!(error instanceof AgentCleanupIdentityMismatchError)) {
                  note = "completed cleanup path could not be verified; replacement preserved";
                }
              }
              if (replacementPresent) {
                await markCleanupPathDone(cleanupPath, note);
                protectedCleanupPaths.push({
                  cleanupPath,
                  protectAliases: true,
                  terminal: true,
                  note,
                });
              }
              continue;
            }
            const refreshedDatabaseFilePaths = resolveSurvivingDatabaseFilePaths(
              await readAgentDeleteDatabaseRegistry(),
              agentId,
            );
            const blockingProtection = protectedCleanupPaths.find(
              ({ cleanupPath: protectedPath, protectAliases }) =>
                ((cleanupPath.kind !== "symlink" || protectAliases) &&
                  (protectedPath.canonicalPath === cleanupPath.canonicalPath ||
                    isPathInside(cleanupPath.canonicalPath, protectedPath.canonicalPath))) ||
                [
                  protectedPath.trashPath,
                  ...(protectAliases ? protectedPath.sourcePaths : []),
                ].some(
                  (protectedSourcePath) =>
                    protectedSourcePath === cleanupPath.trashPath ||
                    isPathInside(cleanupPath.trashPath, protectedSourcePath),
                ),
            );
            const ownedBySurvivor =
              isPathOwnedBySurvivingAgent(
                nextConfig,
                agentId,
                cleanupPath.path,
                refreshedDatabaseFilePaths,
              ) ||
              (cleanupPathCovers(cleanupPath, deleteResult.agentDir, agentDirRegistryPath) &&
                resolveRegisteredAgentIdForDir(deleteResult.agentDir) !== agentId);
            if (blockingProtection || ownedBySurvivor) {
              const terminal = ownedBySurvivor || blockingProtection?.terminal === true;
              const note = ownedBySurvivor
                ? "replacement owned by a surviving agent"
                : blockingProtection?.note;
              if (terminal) {
                await markCleanupPathDone(cleanupPath, note ?? "protected replacement preserved");
              }
              protectedCleanupPaths.push({
                cleanupPath,
                protectAliases: blockingProtection?.protectAliases ?? false,
                terminal,
                note,
              });
              continue;
            }
            const outcome = cleanupPath.preparationError
              ? cleanupFailure(cleanupPath.path, cleanupPath.preparationError)
              : await removeAgentPath(cleanupPath, deletion);
            if ("removed" in outcome) {
              removed.push(outcome.removed);
              await markCleanupPathDone(cleanupPath);
            } else if ("skipped" in outcome) {
              await markCleanupPathDone(cleanupPath, outcome.skipped.reason);
              protectedCleanupPaths.push({
                cleanupPath,
                protectAliases: true,
                terminal: true,
                note: outcome.skipped.reason,
              });
            } else {
              failed.push(outcome.failed);
              protectedCleanupPaths.push({
                cleanupPath,
                protectAliases: true,
                terminal: false,
              });
            }
          }
          if (
            workspaceCleanupPaths.length > 0 &&
            workspaceCleanupPaths.every((cleanupPath) => cleanupPath.done) &&
            legacyPlan &&
            statePlan
          ) {
            try {
              await removeLegacyWorkspaceStateForReset(legacyPlan, {
                assertCurrent: deletion.assertCurrentFinal,
              });
              await deletion.assertCurrentAsync();
              await deleteWorkspaceState(statePlan, { deletion });
            } catch {
              // Best-effort cleanup. A later explicit reset can remove stale rows.
            }
          }
          await deletion.assertCurrentAsync();
          const agentDirCleanupPaths = cleanupPaths.filter((cleanupPath) =>
            cleanupPathCovers(cleanupPath, deleteResult.agentDir, agentDirRegistryPath),
          );
          if (
            agentDirCleanupPaths.length > 0 &&
            agentDirCleanupPaths.every((cleanupPath) => cleanupPath.done)
          ) {
            unregisterResolvedAgentDir({ agentId, agentDir: agentDirRegistryPath });
          }
        }
        await finishAgentDeleteDatabases({
          deletion,
          agentDir: agentDirRegistryPath,
          deleteFiles,
          complete: failed.length === 0 && !purgeFailed,
        });
        return {
          ok: true,
          agentId,
          removedBindings: deleteResult.removedBindings,
          removed,
          failed,
          ...(purgeFailed ? { purgeFailed: true as const } : {}),
        };
      });
    },
  );
  if (result) {
    return result;
  }
  if (options.writeOptions) {
    getRuntimeConfigWriteApplication(options.writeOptions)?.claim()?.settle("applied");
  }
  return { ok: true, agentId, removedBindings: 0, removed: [], failed: [] };
}
