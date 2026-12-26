import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withDatabaseEngineSelection } from "./database-engine/context.js";
import {
  acquireConfiguredGatewayPostgresOwner,
  resumeActiveGatewayPostgresOwners,
  suspendActiveGatewayPostgresOwners,
} from "./gateway-postgres-owner.js";

class FakePgClient extends EventEmitter {
  static instances: FakePgClient[] = [];
  queries: Array<{ text: string; values?: unknown[] }> = [];
  connectionParameters: { application_name?: string };
  connected = false;
  ended = false;

  constructor(config?: { application_name?: string }) {
    super();
    this.connectionParameters = { application_name: config?.application_name ?? "" };
    FakePgClient.instances.push(this);
  }

  async connect(): Promise<void> {
    this.connected = true;
  }

  async query(q: { text: string; values?: unknown[] }) {
    this.queries.push(q);
    if (q.text.includes("pg_try_advisory_lock")) {
      return { rows: [{ acquired: true }] };
    }
    return { rows: [] };
  }

  async end(): Promise<void> {
    if (this.ended) {
      return;
    }
    this.ended = true;
    this.emit("end");
  }
}

vi.mock("pg", () => ({
  Client: FakePgClient,
}));

afterEach(() => {
  FakePgClient.instances = [];
});

describe("gateway postgres owner sleep/wake lifecycle", () => {
  it("releases advisory lock on suspend without triggering onLost and re-acquires on resume", async () => {
    const onLost = vi.fn();
    const onContention = vi.fn();

    await withDatabaseEngineSelection(
      {
        effectiveEngines: {
          state: "postgres",
          agent: "sqlite",
          workboard: "sqlite",
          logbook: "sqlite",
          "team-reports": "sqlite",
          quarantine: "sqlite",
          "managed-update": "sqlite",
          "package-activation": "sqlite",
        },
        postgres: {
          connection: "postgres://example.test/openclaw",
          schemaPrefix: "tenant_a",
          ownership: "installation",
        },
      },
      async () => {
        const owner = await acquireConfiguredGatewayPostgresOwner({
          onContention,
          onLost,
          heartbeatMs: 50,
          timeoutMs: 1_000,
        });
        expect(owner).toBeDefined();
        expect(FakePgClient.instances).toHaveLength(1);
        const firstClient = FakePgClient.instances[0]!;
        expect(firstClient.queries.some((q) => q.text.includes("pg_try_advisory_lock"))).toBe(true);

        const suspended = await suspendActiveGatewayPostgresOwners();
        expect(suspended).toEqual({ advisoryLockReleased: true });
        expect(firstClient.ended).toBe(true);
        expect(firstClient.queries.some((q) => q.text.includes("pg_advisory_unlock"))).toBe(true);
        // Critical invariant: suspending MUST NOT trigger onLost gateway shutdown!
        expect(onLost).not.toHaveBeenCalled();

        // Wait longer than heartbeatMs to verify paused heartbeat does not query or trigger onLost
        await new Promise<void>((resolve) => {
          setTimeout(() => resolve(), 90);
        });
        expect(onLost).not.toHaveBeenCalled();

        // Resume re-establishes a new client, re-acquires advisory lock, and restarts heartbeat
        const resumed = await resumeActiveGatewayPostgresOwners();
        expect(resumed).toEqual({ advisoryLockAcquired: true });
        expect(FakePgClient.instances).toHaveLength(2);
        const secondClient = FakePgClient.instances[1]!;
        expect(secondClient.connected).toBe(true);
        expect(secondClient.queries.some((q) => q.text.includes("pg_try_advisory_lock"))).toBe(
          true,
        );

        await vi.waitFor(() =>
          expect(secondClient.queries.some((q) => q.text === "SELECT 1")).toBe(true),
        );
        expect(onLost).not.toHaveBeenCalled();

        await owner!.release();
        expect(secondClient.ended).toBe(true);
        expect(onLost).not.toHaveBeenCalled();
      },
    );
  });
});
