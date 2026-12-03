import { lstatSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import pMap from "p-map";
import type { AgentsRestoreManyParams } from "../../../packages/gateway-protocol/src/index.js";
import { settleAgentCreationTombstone } from "../../agents/agent-create-restoration.js";
import { validateAgentIdInput } from "../../agents/agent-create.js";
import {
  resolveAgentWorkspaceDir,
  resolveEffectiveAgentDir,
} from "../../agents/agent-scope-config.js";
import { sanitizeAgentIdentityLine } from "../../agents/identity-file.js";
import { applyAgentConfig, listAgentEntries } from "../../commands/agents.config.js";
import { withConfigMutationExclusive } from "../../config/config.js";
import type { ConfigWriteOptions } from "../../config/io.js";
import { resolveAgentModelPrimaryValue } from "../../config/model-input.js";
import {
  attachConfigWriteAfterCommit,
  copyRuntimeConfigWriteApplication,
} from "../../config/runtime-write-application.js";
import { resolveConfiguredAgentDatabaseTargets } from "../../config/sessions/targets.js";
import type { AgentEntryConfig } from "../../config/types.agents.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { AgentEntrySchema } from "../../config/zod-schema.agent-runtime.js";
import { getDatabaseEngineInput } from "../../infra/database-engine/context.js";
import { sameFileMutationFingerprint } from "../../infra/file-descriptor.js";
import { resolveSqliteDatabaseFilePaths } from "../../infra/sqlite-files.js";
import { runWithAgentCreationClaim } from "../../state/agent-creation-claim.js";
import {
  readAgentDeletionJournalForCreation,
  readAgentDeletionRecoveryHoldsInWorker,
} from "../../state/agent-deletion-journal.read.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../../state/openclaw-agent-db-contract.js";
import { isSameOpenClawAgentDatabasePath } from "../../state/openclaw-agent-db.paths.js";
import { createAgentSchemaInspectionWorker } from "../../state/openclaw-agent-schema-inspection-worker.js";
import { reviveAgentDatabasesAfterConfigCommit } from "../server-reload-agent-databases.js";
import { AgentRosterRestoreError, publishRetainedAgentRoster } from "./agents-config-mutations.js";

const RESTORE_INSPECTION_CONCURRENCY = 4;

type RestoreAgent = AgentsRestoreManyParams["agents"][number];

function validateRetainedAgentEntry(
  config: OpenClawConfig,
  params: {
    agentId: string;
    name: string;
    workspace: string;
    model: string | undefined;
    entry: Record<string, unknown> | undefined;
  },
): AgentEntryConfig | undefined {
  const { agentId, name, workspace, model, entry } = params;
  if (entry === undefined) {
    return undefined;
  }
  if (entry.id !== undefined && entry.id !== agentId) {
    throw new AgentRosterRestoreError(
      `Retained agent "${agentId}" entry id conflicts with agentId.`,
    );
  }
  const parsed = AgentEntrySchema.safeParse({ ...entry, id: agentId });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const location = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
    throw new AgentRosterRestoreError(
      `Retained agent "${agentId}" entry is invalid: ${location}${issue?.message ?? "invalid agent config"}`,
    );
  }
  if (parsed.data.workspace !== undefined && path.normalize(parsed.data.workspace) !== workspace) {
    throw new AgentRosterRestoreError(
      `Retained agent "${agentId}" entry workspace conflicts with retained workspace.`,
    );
  }
  if (parsed.data.name !== undefined && sanitizeAgentIdentityLine(parsed.data.name) !== name) {
    throw new AgentRosterRestoreError(
      `Retained agent "${agentId}" entry name conflicts with retained name.`,
    );
  }
  if (
    model !== undefined &&
    parsed.data.model !== undefined &&
    resolveAgentModelPrimaryValue(parsed.data.model) !== model
  ) {
    throw new AgentRosterRestoreError(
      `Retained agent "${agentId}" entry model conflicts with retained model.`,
    );
  }
  const expectedAgentDir = path.normalize(resolveEffectiveAgentDir(config, agentId));
  if (
    parsed.data.agentDir !== undefined &&
    path.normalize(parsed.data.agentDir) !== expectedAgentDir
  ) {
    throw new AgentRosterRestoreError(
      `Retained agent "${agentId}" entry agentDir must match its canonical directory.`,
    );
  }
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed.data)) {
    if (key === "id" || value === undefined || !Object.hasOwn(entry, key)) {
      continue;
    }
    normalized[key] = value;
  }
  return normalized as AgentEntryConfig;
}

export function prepareRetainedPostgresRoster(
  config: OpenClawConfig,
  request: readonly RestoreAgent[],
) {
  const ids = new Set<string>();
  const stores = new Set<string>();
  const schemas = new Set<string>();
  let nextConfig = config;
  const agents = request.map((agent) => {
    const { agentId, storeId, schema } = agent;
    const id = validateAgentIdInput(agentId);
    const name = sanitizeAgentIdentityLine(agent.name);
    const workspace = path.normalize(agent.workspace);
    const model = agent.model?.trim();
    if (
      !id.ok ||
      id.agentId !== agentId ||
      !name ||
      !path.isAbsolute(workspace) ||
      !storeId.trim() ||
      !/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(schema)
    ) {
      throw new AgentRosterRestoreError(
        "Retained roster requires a canonical agent ID, name and absolute workspace.",
      );
    }
    if (ids.has(agentId) || stores.has(storeId) || schemas.has(schema)) {
      throw new AgentRosterRestoreError("Retained roster repeats an agent or PostgreSQL store.");
    }
    ids.add(agentId);
    stores.add(storeId);
    schemas.add(schema);
    const validatedEntry = validateRetainedAgentEntry(config, {
      agentId,
      name,
      workspace,
      model,
      entry: agent.entry,
    });
    const effectiveModel =
      model ??
      (validatedEntry?.model !== undefined
        ? resolveAgentModelPrimaryValue(validatedEntry.model)
        : undefined);
    const existing = listAgentEntries(config).find((entry) => entry.id === agentId);
    if (existing) {
      const entryConflicts =
        validatedEntry !== undefined &&
        Object.entries(validatedEntry).some(
          ([key, value]) => !isDeepStrictEqual(existing[key as keyof typeof existing], value),
        );
      if (
        existing.name !== name ||
        resolveAgentWorkspaceDir(config, agentId) !== workspace ||
        (model !== undefined && resolveAgentModelPrimaryValue(existing.model) !== model) ||
        entryConflicts
      ) {
        throw new AgentRosterRestoreError(
          `Configured agent "${agentId}" conflicts with retained roster.`,
        );
      }
    } else {
      nextConfig = applyAgentConfig(nextConfig, {
        agentId,
        name,
        workspace,
        model,
        identity: validatedEntry?.identity ?? { name },
      });
      if (validatedEntry !== undefined) {
        const currentEntry = nextConfig.agents?.entries?.[agentId];
        nextConfig = {
          ...nextConfig,
          agents: {
            ...nextConfig.agents,
            entries: {
              ...nextConfig.agents?.entries,
              [agentId]: {
                ...currentEntry,
                ...validatedEntry,
                name,
                workspace,
                ...(validatedEntry.model !== undefined
                  ? { model: validatedEntry.model }
                  : model !== undefined
                    ? { model }
                    : {}),
                identity: validatedEntry.identity ?? currentEntry?.identity ?? { name },
              },
            },
          },
        };
      }
    }
    return {
      agentId,
      name,
      workspace,
      storeId,
      schema,
      agentDir: resolveEffectiveAgentDir(nextConfig, agentId),
      ...(effectiveModel ? { model: effectiveModel } : {}),
    };
  });
  return { nextConfig, agents };
}

export async function restoreRetainedPostgresRoster(params: {
  agents: readonly RestoreAgent[];
  assertCurrent: () => void;
  writeOptions: ConfigWriteOptions;
  warn?: (message: string) => void;
}) {
  if (!getDatabaseEngineInput("agent")) {
    throw new AgentRosterRestoreError("Retained roster restore requires PostgreSQL agent storage.");
  }
  return await withConfigMutationExclusive(async (config) => {
    const { nextConfig, agents } = prepareRetainedPostgresRoster(config, params.agents);
    const recoveryHolds = await readAgentDeletionRecoveryHoldsInWorker();
    const journal = await Promise.all(
      agents.map(({ agentId }) => readAgentDeletionJournalForCreation(agentId)),
    );
    const targets = resolveConfiguredAgentDatabaseTargets(nextConfig, {
      env: process.env,
      nativeAgentIds: new Set(agents.map(({ agentId }) => agentId)),
    });
    const workspacePaths = new Set<string>();
    const retained = agents.map((agent, index) => {
      const { agentDir, agentId, workspace } = agent;
      if (recoveryHolds.some((entry) => entry.agentId === agentId)) {
        throw new AgentRosterRestoreError(`Agent "${agentId}" requires held database recovery.`);
      }
      const workspacePath = realpathSync(workspace);
      if (!statSync(workspacePath).isDirectory() || workspacePaths.has(workspacePath)) {
        throw new AgentRosterRestoreError(
          `Agent "${agentId}" requires its own restored workspace.`,
        );
      }
      workspacePaths.add(workspacePath);
      const pathname = path.join(agentDir, "openclaw-agent.sqlite");
      const canonical = realpathSync(pathname);
      const fingerprint = lstatSync(pathname, { bigint: true });
      if (
        !fingerprint.isFile() ||
        targets.some(
          (target) =>
            target.agentId === agentId && !isSameOpenClawAgentDatabasePath(target.path, pathname),
        )
      ) {
        throw new AgentRosterRestoreError(
          `Agent "${agentId}" requires its canonical retained database.`,
        );
      }
      const deletion = journal[index];
      const databaseFiles = new Set(resolveSqliteDatabaseFilePaths(pathname));
      if (
        deletion &&
        (!deletion.cleanupCompleted ||
          deletion.deleteFiles ||
          path.normalize(deletion.agentDir) !== path.normalize(agentDir) ||
          path.normalize(deletion.workspaceDir) !== workspace ||
          deletion.databasePaths.some((location) => !databaseFiles.has(path.resolve(location))))
      ) {
        throw new AgentRosterRestoreError(`Agent "${agentId}" has incompatible deletion custody.`);
      }
      return { agent, deletion, pathname, fingerprint, canonical };
    });
    const assertCurrent = () => {
      params.assertCurrent();
      for (const { agent, pathname, fingerprint, canonical } of retained) {
        if (
          realpathSync(pathname) !== canonical ||
          !sameFileMutationFingerprint(fingerprint, lstatSync(pathname, { bigint: true }))
        ) {
          throw new AgentRosterRestoreError(
            `Agent "${agent.agentId}" retained anchor changed before publication.`,
          );
        }
      }
    };
    {
      const concurrency = Math.min(RESTORE_INSPECTION_CONCURRENCY, retained.length);
      const workers = Array.from({ length: concurrency }, () =>
        createAgentSchemaInspectionWorker(),
      );
      let cursor = 0;
      let hasError = false;
      let firstError: unknown;
      try {
        await Promise.all(
          workers.map(async (inspector) => {
            while (!hasError) {
              const item = retained[cursor++];
              if (!item) {
                return;
              }
              try {
                assertCurrent();
                const inspection = await inspector.inspect({
                  pathname: item.pathname,
                  agentId: item.agent.agentId,
                  env: process.env,
                  supportedVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
                  inspectOwnership: true,
                  expectedPostgresIdentity: {
                    storeId: item.agent.storeId,
                    namespace: item.agent.schema,
                  },
                });
                if (
                  !inspection ||
                  inspection.failure ||
                  inspection.reason ||
                  inspection.version !== OPENCLAW_AGENT_SCHEMA_VERSION ||
                  inspection.agentSchemaMeta?.agentId !== item.agent.agentId ||
                  inspection.agentSchemaMeta.role !== "agent" ||
                  inspection.agentSchemaMeta.schemaVersion !== inspection.version
                ) {
                  throw new AgentRosterRestoreError(
                    `Agent "${item.agent.agentId}" does not own a current retained PostgreSQL store.`,
                  );
                }
              } catch (error) {
                if (!hasError) {
                  hasError = true;
                  firstError = error;
                }
                return;
              }
            }
          }),
        );
        if (hasError) {
          throw firstError;
        }
      } finally {
        await Promise.allSettled(workers.map((inspector) => inspector[Symbol.asyncDispose]()));
      }
    }
    assertCurrent();
    const published = nextConfig !== config;
    const reviveAndSettle = async () => {
      await reviveAgentDatabasesAfterConfigCommit(
        agents.map(({ agentId }) => agentId),
        params.warn ?? (() => {}),
      );
      await pMap(retained, ({ deletion }) => settleAgentCreationTombstone(deletion), {
        concurrency: RESTORE_INSPECTION_CONCURRENCY,
      });
    };
    if (published) {
      const agentIds = retained.flatMap(({ agent, deletion }) => (deletion ? [agent.agentId] : []));
      await runWithAgentCreationClaim({ agentIds }, async (settle) => {
        const writeOptions = attachConfigWriteAfterCommit(
          copyRuntimeConfigWriteApplication(params.writeOptions, {
            ...params.writeOptions,
            assertConfigPathForWrite: assertCurrent,
            beforeCommit: async () => {
              assertCurrent();
              await params.writeOptions.beforeCommit?.();
              await settle();
            },
          }),
          reviveAndSettle,
        );
        await publishRetainedAgentRoster(config, nextConfig, writeOptions);
      });
    } else {
      // Exact replay resumes reader revival and tombstone settlement without a new write.
      await reviveAndSettle();
    }
    return { agents, published };
  });
}
