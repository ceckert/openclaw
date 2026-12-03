import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateAgentsRestoreManyParams } from "../../../packages/gateway-protocol/src/index.js";
import { getConfigWriteAfterCommit } from "../../config/runtime-write-application.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { resolveAgentCreationClaimAgentId } from "../../state/agent-creation-claim.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../../state/openclaw-agent-db-contract.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { restoreRetainedPostgresRoster } from "./agents-restore-many.js";

const mocks = vi.hoisted(() => ({
  config: {} as OpenClawConfig,
  inspect: vi.fn(),
  journal: vi.fn(),
  publish: vi.fn(),
  notify: vi.fn(),
  preparePublication: vi.fn(),
  revive: vi.fn(),
  settle: vi.fn(),
}));
vi.mock("../../infra/database-engine/context.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../infra/database-engine/context.js")>();
  return {
    ...original,
    getDatabaseEngineInput: (family: Parameters<typeof original.getDatabaseEngineInput>[0]) =>
      family === "agent" ? { connection: "unused" } : original.getDatabaseEngineInput(family),
  };
});
vi.mock("../../state/agent-deletion-journal.read.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/agent-deletion-journal.read.js")>()),

  readAgentDeletionRecoveryHoldsInWorker: async () => [],
  readAgentDeletionJournalForCreation: mocks.journal,
}));
vi.mock("../../agents/agent-create-restoration.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-create-restoration.js")>()),

  settleAgentCreationTombstone: mocks.settle,
}));
vi.mock("../../state/openclaw-agent-schema-inspection-worker.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../state/openclaw-agent-schema-inspection-worker.js")
  >()),

  createAgentSchemaInspectionWorker: () => ({
    inspect: mocks.inspect,
    [Symbol.asyncDispose]: async () => {},
  }),
}));
vi.mock("../server-reload-agent-databases.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../server-reload-agent-databases.js")>()),
  reviveAgentDatabasesAfterConfigCommit: mocks.revive,
}));
vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  withConfigMutationExclusive: (run: (config: OpenClawConfig) => Promise<unknown>) =>
    run(mocks.config),
  transformConfigFileWithRetry: async ({
    transform,
    writeOptions,
  }: {
    transform: (config: OpenClawConfig) => { nextConfig: OpenClawConfig };
    writeOptions: {
      beforeCommit?: () => void | Promise<void>;
      afterCommit?: () => void | Promise<void>;
    };
  }) => {
    const { nextConfig } = transform(mocks.config);
    await mocks.preparePublication();
    await writeOptions.beforeCommit?.();
    mocks.publish(nextConfig);
    mocks.config = nextConfig;
    try {
      await getConfigWriteAfterCommit(writeOptions)?.();
    } finally {
      mocks.notify(nextConfig);
    }
  },
}));

let directory: string;
let request: Parameters<typeof restoreRetainedPostgresRoster>[0];

beforeEach(() => {
  vi.resetAllMocks();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "retained-roster-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", directory);
  mocks.config = { agents: { entries: { main: { name: "Main" } } } };
  mocks.inspect.mockImplementation(async ({ agentId }: { agentId: string }) => ({
    version: OPENCLAW_AGENT_SCHEMA_VERSION,
    agentSchemaMeta: { role: "agent", agentId, schemaVersion: OPENCLAW_AGENT_SCHEMA_VERSION },
  }));
  request = {
    agents: ["first", "second"].map((agentId) => {
      const workspace = path.join(directory, "workspaces", agentId);
      const agentDir = path.join(directory, "agents", agentId, "agent");
      fs.mkdirSync(workspace, { recursive: true });
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(path.join(agentDir, "openclaw-agent.sqlite"), "synthetic anchor");
      return { agentId, name: agentId, workspace, storeId: agentId, schema: `store_${agentId}` };
    }),
    assertCurrent: vi.fn(),
    writeOptions: {},
  };
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("retained PostgreSQL roster", () => {
  it("admits two exact stores, publishes once and replays without another write", async () => {
    const first = await restoreRetainedPostgresRoster(request);
    expect(first.published).toBe(true);
    expect(mocks.inspect.mock.calls.map(([input]) => input.expectedPostgresIdentity)).toEqual([
      { storeId: "first", namespace: "store_first" },
      { storeId: "second", namespace: "store_second" },
    ]);
    expect(mocks.config.agents?.entries).toMatchObject({ first: {}, second: {}, main: {} });
    expect(await restoreRetainedPostgresRoster(request)).toEqual({ ...first, published: false });
    expect(mocks.publish).toHaveBeenCalledTimes(1);
  });

  it("publishes nothing when admission of a later agent fails", async () => {
    mocks.inspect.mockImplementation(async ({ agentId }) => {
      if (agentId === "second") {
        throw new Error("wrong store");
      }
      return {
        version: OPENCLAW_AGENT_SCHEMA_VERSION,
        agentSchemaMeta: { agentId, role: "agent", schemaVersion: OPENCLAW_AGENT_SCHEMA_VERSION },
      };
    });
    await expect(restoreRetainedPostgresRoster(request)).rejects.toThrow("wrong store");
    expect(mocks.inspect).toHaveBeenCalledTimes(2);
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.settle).not.toHaveBeenCalled();
  });

  it("scopes retained deletion admission to each requested identity and settles before publication", async () => {
    const journals = request.agents.map(({ agentId, workspace }) => {
      const agentDir = path.join(directory, "agents", agentId, "agent");
      return {
        agentId,
        agentDir,
        workspaceDir: workspace,
        databasePaths: [path.join(agentDir, "openclaw-agent.sqlite")],
        cleanupCompleted: true,
        deleteFiles: false,
        operationId: `retained-delete-${agentId}`,
      };
    });
    const statePath = resolveOpenClawStateSqlitePath(process.env);
    mocks.journal.mockImplementation(async (id: string) =>
      journals.find(({ agentId }) => agentId === id),
    );
    mocks.preparePublication.mockImplementation(() => {
      for (const { agentId } of journals) {
        if (resolveAgentCreationClaimAgentId(agentId, statePath) !== agentId) {
          throw new Error(
            `OpenClaw agent database is unavailable while agent ${agentId} is deleted.`,
          );
        }
      }
      expect(resolveAgentCreationClaimAgentId("foreign-agent", statePath)).toBeUndefined();
    });
    mocks.publish.mockImplementation(() => {
      for (const { agentId } of journals) {
        expect(resolveAgentCreationClaimAgentId(agentId, statePath)).toBeUndefined();
      }
      expect(mocks.settle).not.toHaveBeenCalled();
    });

    await expect(restoreRetainedPostgresRoster(request)).resolves.toMatchObject({
      published: true,
    });
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    expect(mocks.settle.mock.calls).toEqual(journals.map((journal) => [journal]));
  });

  it("revives retired readers before settling tombstones and before notifying reload", async () => {
    const events: string[] = [];
    const journals = request.agents.map(({ agentId, workspace }) => {
      const agentDir = path.join(directory, "agents", agentId, "agent");
      return {
        agentId,
        agentDir,
        workspaceDir: workspace,
        databasePaths: [path.join(agentDir, "openclaw-agent.sqlite")],
        cleanupCompleted: true,
        deleteFiles: false,
        operationId: `retained-delete-${agentId}`,
      };
    });
    mocks.journal.mockImplementation(async (id: string) =>
      journals.find(({ agentId }) => agentId === id),
    );
    mocks.publish.mockImplementation(() => {
      events.push("publish");
    });
    mocks.revive.mockImplementation(async (agentIds: readonly string[]) => {
      events.push(`revive:${agentIds.join(",")}`);
    });
    mocks.settle.mockImplementation(async (deletion?: { operationId?: string }) => {
      if (deletion?.operationId) {
        events.push(`settle:${deletion.operationId}`);
      }
    });
    mocks.notify.mockImplementation(() => {
      events.push("notify");
    });

    await expect(restoreRetainedPostgresRoster(request)).resolves.toMatchObject({
      published: true,
    });
    expect(events).toEqual([
      "publish",
      "revive:first,second",
      "settle:retained-delete-first",
      "settle:retained-delete-second",
      "notify",
    ]);

    events.length = 0;
    await expect(restoreRetainedPostgresRoster(request)).resolves.toMatchObject({
      published: false,
    });
    expect(events).toEqual([
      "revive:first,second",
      "settle:retained-delete-first",
      "settle:retained-delete-second",
    ]);
  });

  it("resumes tombstone settlement after publication without changing config", async () => {
    const agent = request.agents[1];
    const agentDir = path.join(directory, "agents", agent.agentId, "agent");
    const journal = {
      agentDir,
      workspaceDir: agent.workspace,
      databasePaths: [path.join(agentDir, "openclaw-agent.sqlite")],
      cleanupCompleted: true,
      deleteFiles: false,
      operationId: "retained-delete",
    };
    mocks.journal.mockImplementation(async (id: string) =>
      id === agent.agentId ? journal : undefined,
    );
    mocks.settle
      .mockImplementationOnce(async () => undefined)
      .mockRejectedValueOnce(new Error("interrupted after commit"));
    await expect(restoreRetainedPostgresRoster(request)).rejects.toThrow(
      "interrupted after commit",
    );
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    expect(await restoreRetainedPostgresRoster(request)).toMatchObject({ published: false });
    expect(mocks.settle).toHaveBeenLastCalledWith(journal);
    expect(mocks.publish).toHaveBeenCalledTimes(1);
  });

  it("applies optional full agent entry fields in one publish and replays cleanly", async () => {
    const richRequest: Parameters<typeof restoreRetainedPostgresRoster>[0] = {
      ...request,
      agents: [
        {
          ...request.agents[0],
          entry: {
            identity: { name: "First Agent", emoji: "🐙" },
            model: { primary: "anthropic/claude-sonnet-4-6", fallbacks: ["openai/gpt-5.4"] },
            tools: { profile: "coding" },
            sandbox: { mode: "off" },
            subagents: { allowAgents: ["second"] },
          },
        },
        {
          ...request.agents[1],
          model: "openai/gpt-5.4",
          entry: {
            tools: { deny: ["browser"] },
          },
        },
      ],
    };
    expect(validateAgentsRestoreManyParams({ agents: richRequest.agents })).toBe(true);
    expect(validateAgentsRestoreManyParams({ agents: request.agents })).toBe(true);

    const first = await restoreRetainedPostgresRoster(richRequest);
    expect(first.published).toBe(true);
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    expect(mocks.config.agents?.entries?.first).toMatchObject({
      name: "first",
      workspace: request.agents[0].workspace,
      identity: { name: "First Agent", emoji: "🐙" },
      model: { primary: "anthropic/claude-sonnet-4-6", fallbacks: ["openai/gpt-5.4"] },
      tools: { profile: "coding" },
      sandbox: { mode: "off" },
      subagents: { allowAgents: ["second"] },
    });
    expect(mocks.config.agents?.entries?.second).toMatchObject({
      name: "second",
      workspace: request.agents[1].workspace,
      model: "openai/gpt-5.4",
      tools: { deny: ["browser"] },
      identity: { name: "second" },
    });

    const replay = await restoreRetainedPostgresRoster(richRequest);
    expect(replay.published).toBe(false);
    expect(mocks.publish).toHaveBeenCalledTimes(1);

    await expect(
      restoreRetainedPostgresRoster({
        ...richRequest,
        agents: [
          {
            ...richRequest.agents[0],
            entry: { tools: { profile: "minimal" } },
          },
          richRequest.agents[1],
        ],
      }),
    ).rejects.toThrow('Configured agent "first" conflicts with retained roster.');
  });

  it("rejects invalid or conflicting optional agent entry fields before inspection", async () => {
    await expect(
      restoreRetainedPostgresRoster({
        ...request,
        agents: [
          {
            ...request.agents[0],
            entry: { unknownField: true },
          },
        ],
      }),
    ).rejects.toThrow('Retained agent "first" entry is invalid');
    await expect(
      restoreRetainedPostgresRoster({
        ...request,
        agents: [
          {
            ...request.agents[0],
            entry: { workspace: "/tmp/other-workspace" },
          },
        ],
      }),
    ).rejects.toThrow('Retained agent "first" entry workspace conflicts with retained workspace.');
    expect(mocks.inspect).not.toHaveBeenCalled();
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it("inspects retained PostgreSQL stores concurrently with bounded concurrency", async () => {
    const agentIds = ["a1", "a2", "a3", "a4", "a5", "a6"];
    const batchAgents = agentIds.map((agentId) => {
      const workspace = path.join(directory, "workspaces", agentId);
      const agentDir = path.join(directory, "agents", agentId, "agent");
      fs.mkdirSync(workspace, { recursive: true });
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(path.join(agentDir, "openclaw-agent.sqlite"), "synthetic anchor");
      return { agentId, name: agentId, workspace, storeId: agentId, schema: `store_${agentId}` };
    });
    let active = 0;
    let maxActive = 0;
    const fourthEntered = createDeferredCore();
    const release = createDeferredCore();
    mocks.inspect.mockImplementation(async ({ agentId }: { agentId: string }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      if (maxActive === 4) {
        fourthEntered.resolve();
      }
      await release.promise;
      active -= 1;
      return {
        version: OPENCLAW_AGENT_SCHEMA_VERSION,
        agentSchemaMeta: { role: "agent", agentId, schemaVersion: OPENCLAW_AGENT_SCHEMA_VERSION },
      };
    });

    const pending = restoreRetainedPostgresRoster({
      ...request,
      agents: batchAgents,
    });
    await fourthEntered.promise;
    expect(maxActive).toBe(4);
    release.resolve();

    const result = await pending;
    expect(result.published).toBe(true);
    expect(mocks.inspect).toHaveBeenCalledTimes(6);
    expect(maxActive).toBe(4);
  });
});
