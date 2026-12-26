import { channel as createDiagnosticChannel } from "node:diagnostics_channel";
import {
  BroadcastChannel,
  isMainThread,
  MessageChannel,
  type MessagePort,
  Worker,
  threadId,
} from "node:worker_threads";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  getDatabaseEngineSelection,
  type DatabaseEngineSelection,
} from "../database-engine/context.js";
import { resolveRuntimeProcessEntrypointUrl } from "../runtime-process-url.js";
import { resolveRuntimeWorkerThreadExecArgv } from "../runtime-worker-url.js";
import { recordPostgresPoolSelfRoot, trackNativeWorkerForCpu } from "../worker-cpu.js";
import { withWorkerRoleName, workerScriptName } from "../worker-diagnostic-script.js";
import { closeAllIdlePostgresBridges } from "./idle-bridges.js";
import {
  closePostgresPool,
  postgresPoolState as state,
  recordPostgresPoolFailure,
  type PostgresPoolEndpoint,
  type PostgresPoolEndpoints,
} from "./pool-state.js";

export { closePostgresPool } from "./pool-state.js";

export type PostgresPoolSetup =
  | { host: MessagePort }
  | { connection: import("./protocol.js").BridgeWorkerData };
export type PostgresPoolWorkerData = {
  host: MessagePort;
  signal: SharedArrayBuffer;
  peers: PostgresPoolEndpoint[];
};

type PoolService = {
  channel: MessageChannel;
  signal: SharedArrayBuffer;
  peers: PostgresPoolEndpoint[];
};

const selfRootDiagnostic = createDiagnosticChannel("openclaw.postgres.pool.self-root");

function startPool(): PostgresPoolEndpoints {
  if (!isMainThread && recordPostgresPoolSelfRoot()) {
    const event = { threadId, owner: workerScriptName(process.argv[1] ?? "") };
    selfRootDiagnostic.publish(event);
    const diagnostics = new BroadcastChannel("openclaw.postgres.pool.self-root");
    diagnostics.unref();
    // oxlint-disable-next-line unicorn/require-post-message-target-origin
    diagnostics.postMessage(event);
    diagnostics.close();
    createSubsystemLogger("postgres").warn(
      `PostgreSQL worker ${event.owner} (thread ${threadId}) has no inherited pool; starting its own four I/O services.`,
    );
  }
  const allocation = new SharedArrayBuffer(4);
  const services: PoolService[] = Array.from({ length: 4 }, () => ({
    channel: new MessageChannel(),
    signal: new SharedArrayBuffer(8),
    peers: [],
  }));
  for (let i = 0; i < services.length; i++) {
    for (let j = i + 1; j < services.length; j++) {
      const { port1, port2 } = new MessageChannel();
      services[i]!.peers.push({ port: port1, signal: services[j]!.signal });
      services[j]!.peers.push({ port: port2, signal: services[i]!.signal });
    }
  }
  const endpoints: PostgresPoolEndpoints = {
    services: services.map(({ channel, signal }) => ({ port: channel.port1, signal })),
    allocation,
    nextStep: state.nextStep,
  };
  const url = resolveRuntimeProcessEntrypointUrl("postgresBridge");
  const execArgv = resolveRuntimeWorkerThreadExecArgv(url);
  const workers: Worker[] = [];
  state.endpoints = endpoints;
  state.workers = workers;
  const launch = (index: number) => {
    const service = services[index]!;
    const signal = new Int32Array(service.signal);
    let exited = false;
    const worker = new Worker(
      url,
      withWorkerRoleName(url, {
        workerData: {
          host: service.channel.port2,
          signal: service.signal,
          peers: service.peers,
        } satisfies PostgresPoolWorkerData,
        transferList: [service.channel.port2, ...service.peers.map(({ port }) => port)],
        execArgv,
      }),
    );
    trackNativeWorkerForCpu(worker, url);
    worker.unref();
    service.channel.port1.unref();
    workers[index] = worker;
    const ready = new Promise<void>((resolve, reject) => {
      worker.once("error", reject);
      worker.once("exit", () =>
        reject(
          new Error(
            `PostgreSQL I/O service exited before readiness.${state.nextStep ? ` Run ${state.nextStep}.` : ""}`,
          ),
        ),
      );
      const onMessage = (message: unknown) => {
        if (message && typeof message === "object" && "poolReady" in message) {
          worker.off("message", onMessage);
          resolve();
        }
      };
      worker.on("message", onMessage);
    });
    void ready.catch(() => {});
    state.ready[index] = ready;
    worker.on("error", () => {});
    worker.once("exit", () => {
      exited = true;
      Atomics.store(signal, 1, 1);
      Atomics.notify(signal, 1);
      failedServices.add(index);
    });
    void Promise.resolve(Atomics.waitAsync(signal, 1, 0).value).then(async () => {
      if (!exited) {
        await worker.terminate();
      }
    });
  };
  const failedServices = new Set<number>();
  state.refresh = () => {
    for (const index of failedServices) {
      failedServices.delete(index);
      const replacement: PoolService = {
        channel: new MessageChannel(),
        signal: new SharedArrayBuffer(8),
        peers: [],
      };
      services[index] = replacement;
      endpoints.services[index] = { port: replacement.channel.port1, signal: replacement.signal };
      for (let peerIndex = 0; peerIndex < services.length; peerIndex++) {
        if (peerIndex === index) {
          continue;
        }
        const peer = services[peerIndex]!;
        const { port1, port2 } = new MessageChannel();
        replacement.peers.push({ port: port1, signal: peer.signal });
        workers[peerIndex]!.postMessage({ watch: { port: port2, signal: replacement.signal } }, [
          port2,
        ]);
      }
      launch(index);
    }
  };
  try {
    for (let index = 0; index < services.length; index++) {
      launch(index);
    }
  } catch (error) {
    void closePostgresPool();
    throw error;
  }
  return endpoints;
}

export function getPostgresPool(): PostgresPoolEndpoints {
  if (!state.nextStep) {
    state.refresh?.();
  }
  return state.endpoints ?? startPool();
}

export function createPostgresPoolEndpoints(
  selection: DatabaseEngineSelection | undefined = getDatabaseEngineSelection(),
): PostgresPoolEndpoints | undefined {
  if (
    !state.endpoints &&
    (!selection || !Object.values(selection.effectiveEngines).includes("postgres"))
  ) {
    return undefined;
  }
  const pool = getPostgresPool();
  return {
    ...pool,
    services: pool.services.map(({ port, signal }) => {
      const channel = new MessageChannel();
      port.postMessage({ host: channel.port2 } satisfies PostgresPoolSetup, [channel.port2]);
      return { port: channel.port1, signal };
    }),
  };
}

export function postgresPoolTransferList(pool?: PostgresPoolEndpoints): MessagePort[] {
  return pool?.services.map(({ port }) => port) ?? [];
}

export function createPostgresPoolUnavailableError(nextStep?: string): Error {
  const error = new Error(
    `PostgreSQL I/O service is unavailable.${nextStep ? ` Run ${nextStep}.` : ""}`,
  );
  recordPostgresPoolFailure(error);
  return error;
}

export function selectPostgresPoolService(): PostgresPoolEndpoint & { nextStep?: string } {
  const { allocation, services, nextStep } = getPostgresPool();
  const start = Atomics.add(new Uint32Array(allocation), 0, 1) >>> 0;
  for (let offset = 0; offset < services.length; offset++) {
    const endpoint = services[(start + offset) % services.length]!;
    if (!Atomics.load(new Int32Array(endpoint.signal), 1)) {
      return { ...endpoint, nextStep };
    }
  }
  throw createPostgresPoolUnavailableError(nextStep);
}

export async function preparePostgresPoolForUpdate(nextStep: string): Promise<void> {
  state.nextStep = nextStep;
  const selection = getDatabaseEngineSelection();
  if (
    state.endpoints ||
    (selection && Object.values(selection.effectiveEngines).includes("postgres"))
  ) {
    getPostgresPool().nextStep = nextStep;
    const workers = state.workers ?? [];
    workers.forEach((worker) => worker.ref());
    try {
      await Promise.all(state.ready);
    } finally {
      workers.forEach((worker) => worker.unref());
    }
  }
}

const POSTGRES_POOL_DRAIN_TIMEOUT_MS = 5_000;

function drainWorker(worker: Worker): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      worker.off("message", onMessage);
      worker.off("exit", finish);
      worker.off("error", finish);
      resolve();
    };
    const onMessage = (message: unknown) => {
      if (message && typeof message === "object" && "poolDrained" in message) {
        finish();
      }
    };
    const timer = setTimeout(finish, POSTGRES_POOL_DRAIN_TIMEOUT_MS);
    timer.unref?.();
    worker.on("message", onMessage);
    worker.once("exit", finish);
    worker.once("error", finish);
    try {
      worker.postMessage({ drainTimeoutMs: POSTGRES_POOL_DRAIN_TIMEOUT_MS - 1_000 }, []);
    } catch {
      finish();
    }
  });
}

export async function suspendPostgresPool(): Promise<{ drainedWorkers: number }> {
  closeAllIdlePostgresBridges();
  const workers = state.workers ? [...state.workers] : [];
  const hadPool = workers.length > 0 || state.endpoints !== undefined;
  state.suspended = true;
  if (hadPool) {
    state.wasActiveBeforeSuspend = true;
  }
  if (workers.length > 0) {
    workers.forEach((worker) => worker.ref());
    try {
      await Promise.all(workers.map(drainWorker));
    } finally {
      workers.forEach((worker) => worker.unref());
    }
  }
  await closePostgresPool();
  return { drainedWorkers: workers.length };
}

export async function resumePostgresPool(): Promise<{ resumed: boolean }> {
  const shouldStart =
    state.wasActiveBeforeSuspend === true ||
    Object.values(getDatabaseEngineSelection()?.effectiveEngines ?? {}).includes("postgres");
  state.suspended = false;
  state.wasActiveBeforeSuspend = false;
  if (!shouldStart) {
    return { resumed: true };
  }
  getPostgresPool();
  const workers = state.workers ?? [];
  workers.forEach((worker) => worker.ref());
  try {
    await Promise.all(state.ready);
  } finally {
    workers.forEach((worker) => worker.unref());
  }
  return { resumed: true };
}
