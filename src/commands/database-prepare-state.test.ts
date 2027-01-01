import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as databaseContext from "../infra/database-engine/context.js";
import * as physicalStore from "../infra/database-engine/physical-store.js";
import * as postgresStoreMetadata from "../infra/database-engine/postgres-store-metadata.js";
import * as gatewayStateOwner from "../infra/gateway-state-owner.js";
import { readConfigMachineStateRowInDatabase } from "../state/config-machine-state-row.js";
import { writeConfigMachineStateInDatabase } from "../state/config-machine-state-write.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../state/openclaw-state-db-contract.js";
import * as stateDbEngine from "../state/openclaw-state-db-engine.js";
import * as stateDb from "../state/openclaw-state-db.js";
import { CONVERGED_BUILD_KEY } from "../state/state-upgrade.js";
import * as version from "../version.js";
import * as configPreflight from "./config-preflight-snapshot.js";
import { prepareDatabaseState } from "./database-prepare-state.js";

const roots = useAutoCleanupTempDirTracker(afterEach);

describe("prepareDatabaseState --mark-converged", () => {
  afterEach(async () => {
    await stateDb.closeOpenClawStateDatabaseAsync();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  function setup(namespaceExists: boolean) {
    const root = roots.make("prepare-state-unit-");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(path.join(stateDir, "state"), { recursive: true });
    vi.stubEnv("OPENCLAW_HOME", root);
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);

    const storeId = randomUUID();
    const namespace = `octogee_state_${storeId.replaceAll("-", "").slice(0, 16)}`;
    const { db } = stateDb.openOpenClawStateDatabase({ env: process.env });

    vi.spyOn(configPreflight, "readConfigSnapshotForEngineSelection").mockResolvedValue({
      valid: true,
    } as Awaited<ReturnType<typeof configPreflight.readConfigSnapshotForEngineSelection>>);
    vi.spyOn(databaseContext, "getDatabaseEngineInput").mockReturnValue({
      connection: "postgres://unused",
      schemaPrefix: "octogee",
    });
    vi.spyOn(gatewayStateOwner, "acquireStateDatabaseSchemaLease").mockReturnValue({
      assertCurrent() {},
      release() {},
      run: (fn) => fn(),
    } as ReturnType<typeof gatewayStateOwner.acquireStateDatabaseSchemaLease>);
    vi.spyOn(physicalStore, "readBackupEngine").mockReturnValue({
      engine: "postgres",
      storeId,
      namespace,
    });
    vi.spyOn(postgresStoreMetadata, "withPostgresConnection").mockImplementation(
      async (_input, fn) =>
        fn({
          query: async () => ({ rows: namespaceExists ? [{ "?column?": 1 }] : [] }),
        } as never),
    );
    vi.spyOn(stateDb, "withOpenClawStateStartupMigrationCheckpointDatabase").mockImplementation(
      (callback) => callback(db),
    );
    vi.spyOn(stateDb, "closeOpenClawStateDatabaseByPathAsync").mockResolvedValue(undefined);
    vi.spyOn(stateDbEngine, "openExistingStatePostgresConnection").mockReturnValue({
      database: { db },
      close: () => true,
    } as never);

    return { storeId, namespace, db };
  }

  it("writes the converged build receipt when initializing a new namespace with markConverged", async () => {
    const { storeId, namespace, db } = setup(false);
    const expectedBuild = "build-prepare-state-1";
    vi.spyOn(version, "resolveRuntimeServiceBuildId").mockReturnValue(expectedBuild);

    const result = await prepareDatabaseState({
      expectedStoreId: storeId,
      expectedNamespace: namespace,
      markConverged: true,
    });

    expect(result).toMatchObject({
      ok: true,
      status: "prepared",
      schemaVersion: OPENCLAW_STATE_SCHEMA_VERSION,
      convergedBuild: expectedBuild,
    });
    expect(readConfigMachineStateRowInDatabase(db, CONVERGED_BUILD_KEY)?.value_json).toBe(
      JSON.stringify(expectedBuild),
    );
  });

  it("leaves the converged build receipt unset when markConverged is false", async () => {
    const { storeId, namespace, db } = setup(false);

    const result = await prepareDatabaseState({
      expectedStoreId: storeId,
      expectedNamespace: namespace,
      markConverged: false,
    });

    expect(result).toMatchObject({ ok: true, status: "prepared" });
    expect(result.convergedBuild).toBeUndefined();
    expect(readConfigMachineStateRowInDatabase(db, CONVERGED_BUILD_KEY)).toBeUndefined();
  });

  it("preserves an existing namespace convergence receipt even when markConverged is true", async () => {
    const { storeId, namespace, db } = setup(true);
    writeConfigMachineStateInDatabase(db, CONVERGED_BUILD_KEY, "earlier-build");

    const result = await prepareDatabaseState({
      expectedStoreId: storeId,
      expectedNamespace: namespace,
      markConverged: true,
    });

    expect(result).toMatchObject({ ok: true, status: "ready" });
    expect(result.convergedBuild).toBeUndefined();
    expect(readConfigMachineStateRowInDatabase(db, CONVERGED_BUILD_KEY)?.value_json).toBe(
      '"earlier-build"',
    );
  });
});
