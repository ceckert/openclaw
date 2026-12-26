import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { CronService } from "../../cron/service.js";
import { GatewayScheduler } from "../../infra/gateway-scheduler.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { authorizeOperatorScopesForMethod } from "../method-scopes.js";
import { createCoreGatewayMethodDescriptors } from "../methods/core-method-policy.js";
import { coreGatewayHandlers } from "./core-handlers.js";
import { createDatabaseHandlers } from "./database.js";
import { callGatewayHandler } from "./skills.test-helpers.js";

const getChannelPluginMock = vi.hoisted(() => vi.fn());
vi.mock("../../channels/plugins/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../channels/plugins/index.js")>()),
  getChannelPlugin: getChannelPluginMock,
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(async () => {
  getChannelPluginMock.mockReset();
  await closeOpenClawStateDatabaseAsync();
});

const SLEEP_LIFECYCLE_METHODS = [
  "channels.mattermost.suspend",
  "channels.mattermost.resume",
  "database.suspend",
  "database.resume",
  "cron.reconcileAfterSleep",
] as const;

describe("sleep/wake lifecycle RPCs", () => {
  it("registers all 5 RPCs as admin-scoped core gateway methods", () => {
    const descriptors = createCoreGatewayMethodDescriptors(coreGatewayHandlers);
    for (const method of SLEEP_LIFECYCLE_METHODS) {
      expect(coreGatewayHandlers[method]).toBeTypeOf("function");
      expect(descriptors.find((entry) => entry.name === method)).toMatchObject({
        name: method,
        scope: "operator.admin",
        since: "2026.12",
      });
      expect(authorizeOperatorScopesForMethod(method, ["operator.admin"]).allowed).toBe(true);
      expect(
        authorizeOperatorScopesForMethod(method, ["operator.read", "operator.write"]).allowed,
      ).toBe(false);
    }
  });

  it("suspends Mattermost via plugin hook and reports active non-Mattermost external channels", async () => {
    const suspendAccounts = vi.fn(async () => ({
      suspended: true,
      suspendedAtMs: 1_798_216_000_000,
      lastSeenPostByChannel: { ch_abc123: "post_9876" },
    }));
    getChannelPluginMock.mockReturnValue({
      id: "mattermost",
      gateway: { suspendAccounts },
    });

    const result = await callGatewayHandler(
      coreGatewayHandlers,
      "channels.mattermost.suspend",
      {},
      {
        context: {
          getRuntimeSnapshot: () => ({
            channels: {
              telegram: { accountId: "default", running: false, connected: false },
            },
            channelAccounts: {
              mattermost: { default: { accountId: "default", running: true, connected: true } },
              slack: { default: { accountId: "default", running: true, connected: true } },
              discord: { bot: { accountId: "bot", running: false, connected: true } },
              whatsapp: { default: { accountId: "default", running: false, connected: false } },
            },
          }),
        },
      },
    );

    expect(suspendAccounts).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      ok: true,
      response: {
        suspended: true,
        suspendedAtMs: 1_798_216_000_000,
        lastSeenPostByChannel: { ch_abc123: "post_9876" },
        activeExternalChannels: ["discord", "slack"],
      },
      error: undefined,
    });
  });

  it("resumes Mattermost with validated params and returns replay telemetry", async () => {
    const resumeAccounts = vi.fn(async () => ({
      resumed: true,
      reconnectedMs: 42,
      channelsChecked: 3,
      replayedEvents: 2,
    }));
    getChannelPluginMock.mockReturnValue({
      id: "mattermost",
      gateway: { resumeAccounts },
    });

    const invalid = await callGatewayHandler(coreGatewayHandlers, "channels.mattermost.resume", {
      sinceMs: -1,
    });
    expect(invalid.ok).toBe(false);
    expect(resumeAccounts).not.toHaveBeenCalled();

    const ok = await callGatewayHandler(coreGatewayHandlers, "channels.mattermost.resume", {
      sinceMs: 1_798_216_000_000,
      lastSeenPostByChannel: { ch_abc123: "post_9876" },
      immediateReconnect: true,
    });
    expect(resumeAccounts).toHaveBeenCalledWith({
      sinceMs: 1_798_216_000_000,
      lastSeenPostByChannel: { ch_abc123: "post_9876" },
      immediateReconnect: true,
    });
    expect(ok).toEqual({
      ok: true,
      response: {
        resumed: true,
        reconnectedMs: 42,
        channelsChecked: 3,
        replayedEvents: 2,
      },
      error: undefined,
    });
  });

  it("checkpoints open local SQLite WAL and coordinates Postgres pool & advisory lock across database.suspend/resume", async () => {
    const stateDir = tempDirs.make("openclaw-db-sleep-rpc-");
    await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
      const opened = openOpenClawStateDatabase({ env: process.env });
      const sqlite = requireNativeSqliteDatabase(opened.db);
      sqlite.exec("PRAGMA wal_autocheckpoint = 0;");
      sqlite.exec("CREATE TABLE IF NOT EXISTS sleep_wal_test(id INTEGER PRIMARY KEY, val TEXT);");
      sqlite.exec("INSERT INTO sleep_wal_test(val) VALUES ('before-freeze');");
      const walPath = `${opened.path}-wal`;
      expect(fs.statSync(walPath).size).toBeGreaterThan(0);

      // Call real core database.suspend with checkpointWal: true
      const suspendReal = await callGatewayHandler(coreGatewayHandlers, "database.suspend", {
        checkpointWal: true,
      });
      expect(suspendReal).toEqual({
        ok: true,
        response: {
          suspended: true,
          walCheckpointed: true,
          advisoryLockReleased: false,
        },
        error: undefined,
      });
      expect(fs.statSync(walPath, { throwIfNoEntry: false })?.size ?? 0).toBe(0);

      // Call with injected Postgres pool & advisory lock lifecycle deps to verify exact sequencing
      const calls: string[] = [];
      const handlers = createDatabaseHandlers({
        checkpointLocalSqliteWal: () => {
          calls.push("checkpoint");
          return true;
        },
        suspendPostgresPool: async () => {
          calls.push("pool.suspend");
          return { drainedWorkers: 4 };
        },
        resumePostgresPool: async () => {
          calls.push("pool.resume");
          return { resumed: true };
        },
        suspendAdvisoryLock: async () => {
          calls.push("lock.suspend");
          return { advisoryLockReleased: true };
        },
        resumeAdvisoryLock: async () => {
          calls.push("lock.resume");
          return { advisoryLockAcquired: true };
        },
      });

      const invalid = await callGatewayHandler(handlers, "database.suspend", {
        checkpointWal: "yes",
      });
      expect(invalid.ok).toBe(false);

      const suspended = await callGatewayHandler(handlers, "database.suspend", {
        checkpointWal: true,
      });
      expect(suspended).toEqual({
        ok: true,
        response: {
          suspended: true,
          walCheckpointed: true,
          advisoryLockReleased: true,
        },
        error: undefined,
      });

      const resumed = await callGatewayHandler(handlers, "database.resume", {});
      expect(resumed).toEqual({
        ok: true,
        response: {
          resumed: true,
          advisoryLockAcquired: true,
        },
        error: undefined,
      });
      expect(calls).toEqual([
        "checkpoint",
        "pool.suspend",
        "lock.suspend",
        "pool.resume",
        "lock.resume",
      ]);
    });
  });

  it("reconciles cron jobs after sleep: fast-forwards suppressed heartbeats while enqueueing due user jobs", async () => {
    const stateDir = tempDirs.make("openclaw-cron-sleep-rpc-");
    const storePath = path.join(stateDir, "cron", "jobs.json");
    const baseMs = 1_798_216_000_000;
    const sleptAtMs = baseMs;
    const wokeAtMs = baseMs + 2 * 60 * 60 * 1_000; // 2 hours later
    let currentNowMs = baseMs - 60_000;

    await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
      const executedJobIds: string[] = [];
      const cron = new CronService({
        storePath,
        cronEnabled: true,
        defaultAgentId: "main",
        scheduler: new GatewayScheduler(),
        nowMs: () => currentNowMs,
        log: {
          debug: vi.fn(),
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
        },
        enqueueSystemEvent: vi.fn(),
        runIsolatedAgentJob: vi.fn(async ({ job }) => {
          executedJobIds.push(job.id);
          return { status: "ok" as const };
        }),
      });

      try {
        // 1. Add a suppressed background heartbeat/proactive job (every 30m)
        const heartbeatJob = await cron.add({
          name: "Proactive check (main)",
          enabled: true,
          schedule: { kind: "every", everyMs: 30 * 60 * 1_000, anchorMs: baseMs - 60_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          idleOnly: true,
          payload: {
            kind: "agentTurn",
            message: "Review scratch",
            skipIfScratchEmpty: true,
          },
          delivery: { mode: "none" },
        });

        // 2. Add an explicit user-created cron job that becomes due during sleep
        const userJob = await cron.add({
          name: "Morning standup reminder",
          enabled: true,
          schedule: { kind: "every", everyMs: 60 * 60 * 1_000, anchorMs: baseMs - 60_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: {
            kind: "agentTurn",
            message: "Send standup summary",
          },
          delivery: { mode: "none" },
        });

        // Simulate waking 2 hours later
        currentNowMs = wokeAtMs;

        const invalid = await callGatewayHandler(
          coreGatewayHandlers,
          "cron.reconcileAfterSleep",
          { sleptAtMs: wokeAtMs, wokeAtMs: sleptAtMs },
          { context: { cron } },
        );
        expect(invalid.ok).toBe(false);

        const reconciled = await callGatewayHandler(
          coreGatewayHandlers,
          "cron.reconcileAfterSleep",
          { sleptAtMs, wokeAtMs },
          { context: { cron } },
        );

        expect(reconciled.ok).toBe(true);
        expect(reconciled.response).toMatchObject({
          reconciled: true,
          dueJobsEnqueued: 1,
        });
        const response = reconciled.response as {
          reconciled: true;
          dueJobsEnqueued: number;
          nextScheduledWakeAt: number | null;
        };
        expect(response.nextScheduledWakeAt).toBeGreaterThan(wokeAtMs);

        // Suppressed heartbeat job was fast-forwarded past wokeAtMs and NOT executed
        const updatedHeartbeat = await cron.readJob(heartbeatJob.id);
        expect(updatedHeartbeat?.state.nextRunAtMs).toBeGreaterThan(wokeAtMs);
        await vi.waitFor(() => expect(executedJobIds).toEqual([userJob.id]));

        // Idempotent second call for the same wake window enqueues 0 duplicates
        const second = await callGatewayHandler(
          coreGatewayHandlers,
          "cron.reconcileAfterSleep",
          { sleptAtMs, wokeAtMs },
          { context: { cron } },
        );
        expect(second.ok).toBe(true);
        expect(second.response).toMatchObject({
          reconciled: true,
          dueJobsEnqueued: 0,
        });
      } finally {
        cron.stop();
        await cron.waitForIdle();
      }
    });
  });
});
