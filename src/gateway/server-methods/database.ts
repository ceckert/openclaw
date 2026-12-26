import { ErrorCodes } from "../../../packages/gateway-protocol/src/index.js";
import {
  resumeActiveGatewayPostgresOwners,
  suspendActiveGatewayPostgresOwners,
} from "../../infra/gateway-postgres-owner.js";
import { resumePostgresPool, suspendPostgresPool } from "../../infra/postgres-sync/pool.js";
import { checkpointOpenLocalAgentDatabases } from "../../state/openclaw-agent-db-lifecycle.js";
import { checkpointOpenLocalStateDatabases } from "../../state/openclaw-state-db-cache.js";
import { respondError, respondUnavailableOnThrow } from "./response.js";
import type { GatewayRequestHandlers } from "./types.js";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export type DatabaseLifecycleDeps = {
  checkpointLocalSqliteWal: () => Promise<boolean> | boolean;
  suspendPostgresPool: () => Promise<{ drainedWorkers: number }>;
  resumePostgresPool: () => Promise<{ resumed: boolean }>;
  suspendAdvisoryLock: () => Promise<{ advisoryLockReleased: boolean }>;
  resumeAdvisoryLock: () => Promise<{ advisoryLockAcquired: boolean }>;
};

const defaultDatabaseLifecycleDeps: DatabaseLifecycleDeps = {
  checkpointLocalSqliteWal: () => {
    checkpointOpenLocalStateDatabases();
    checkpointOpenLocalAgentDatabases();
    return true;
  },
  suspendPostgresPool,
  resumePostgresPool,
  suspendAdvisoryLock: suspendActiveGatewayPostgresOwners,
  resumeAdvisoryLock: resumeActiveGatewayPostgresOwners,
};

export function createDatabaseHandlers(
  deps: DatabaseLifecycleDeps = defaultDatabaseLifecycleDeps,
): GatewayRequestHandlers {
  return {
    "database.suspend": async ({ params, respond }) => {
      if (!isPlainRecord(params)) {
        respondError(respond, ErrorCodes.INVALID_REQUEST, "invalid database.suspend params");
        return;
      }
      if (params.checkpointWal !== undefined && typeof params.checkpointWal !== "boolean") {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "invalid database.suspend params: checkpointWal must be a boolean",
        );
        return;
      }
      const shouldCheckpointWal = params.checkpointWal === true;
      await respondUnavailableOnThrow(respond, async () => {
        const walCheckpointed = shouldCheckpointWal
          ? Boolean(await deps.checkpointLocalSqliteWal())
          : false;
        await deps.suspendPostgresPool();
        const { advisoryLockReleased } = await deps.suspendAdvisoryLock();
        respond(
          true,
          {
            suspended: true,
            walCheckpointed,
            advisoryLockReleased,
          },
          undefined,
        );
      });
    },
    "database.resume": async ({ params, respond }) => {
      if (!isPlainRecord(params)) {
        respondError(respond, ErrorCodes.INVALID_REQUEST, "invalid database.resume params");
        return;
      }
      await respondUnavailableOnThrow(respond, async () => {
        await deps.resumePostgresPool();
        const { advisoryLockAcquired } = await deps.resumeAdvisoryLock();
        respond(
          true,
          {
            resumed: true,
            advisoryLockAcquired,
          },
          undefined,
        );
      });
    },
  };
}

export const databaseHandlers: GatewayRequestHandlers = createDatabaseHandlers();
