import { createDeferredCore } from "../shared/deferred.js";
import type { ConfigWriteOptions } from "./io.types.js";
import { createMergePatch, mergePatchConflicts } from "./merge-patch.js";
import {
  getRuntimeConfigSnapshot,
  getRuntimeConfigSnapshotMetadata,
  hashRuntimeConfigValue,
  notifyRuntimeConfigWriteListeners,
  type ConfigWriteAfterWrite,
  type RuntimeConfigWritePreparedCandidate,
  type RuntimeConfigSnapshotRefreshOptions,
} from "./runtime-snapshot.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "./types.js";

type DeferredApplication = { status: "deferred"; reason: string; appliesWhen: string };

export type RuntimeConfigWriteApplicationStatus =
  | "applied"
  | "applied-restart-required"
  | "restart-pending"
  | "superseded"
  | "failed"
  | "stopped"
  | "unclaimed"
  | DeferredApplication;

export type RuntimeConfigWriteApplicationClaim = {
  verifiedSshDestinations?: RuntimeConfigSnapshotRefreshOptions["verifiedSshDestinations"];
  settle: (status: RuntimeConfigWriteApplicationStatus) => void;
  acknowledgeDeferred?: (status: DeferredApplication) => void;
  isCarriedBy?: (config: OpenClawConfig) => boolean;
  prepare?: (assertCurrent: () => void) => Promise<void>;
  requireImmediateApplication?: boolean;
  runTransaction?: <T>(run: () => Promise<T>) => Promise<T>;
};

type RuntimeConfigWriteApplication = {
  result: Promise<RuntimeConfigWriteApplicationStatus>;
  readonly claimed: boolean;
  claim: () => RuntimeConfigWriteApplicationClaim | null;
  recordConfigChange: (previous: OpenClawConfig, written: OpenClawConfig) => void;
};

const runtimeConfigWriteApplications = new WeakMap<object, RuntimeConfigWriteApplication>();
const configWriteAfterCommits = new WeakMap<object, () => void | Promise<void>>();

export function createRuntimeConfigWriteApplication(
  runTransaction?: <T>(run: () => Promise<T>) => Promise<T>,
  options: Pick<RuntimeConfigWriteApplicationClaim, "prepare" | "requireImmediateApplication"> & {
    allowDeferredAcknowledgement?: boolean;
  } = {},
): RuntimeConfigWriteApplication {
  const { allowDeferredAcknowledgement, ...activation } = options;
  let claimed = false;
  let settled = false;
  let isCarriedBy: RuntimeConfigWriteApplicationClaim["isCarriedBy"];
  const result = createDeferredCore<RuntimeConfigWriteApplicationStatus>();
  return {
    result: result.promise,
    get claimed() {
      return claimed;
    },
    recordConfigChange: (previous, written) => {
      if (!activation.prepare && !activation.requireImmediateApplication) {
        const patch = createMergePatch(previous, written);
        isCarriedBy = (config) => !settled && !mergePatchConflicts(written, config, patch);
      }
    },
    claim: () => {
      if (claimed) {
        return null;
      }
      claimed = true;
      const acknowledge = (status: RuntimeConfigWriteApplicationStatus) => {
        delete claim.runTransaction;
        delete claim.acknowledgeDeferred;
        result.resolve(status);
      };
      const claim: RuntimeConfigWriteApplicationClaim = {
        ...(allowDeferredAcknowledgement ? { acknowledgeDeferred: acknowledge } : {}),
        settle: (status) => {
          settled = true;
          acknowledge(status);
        },
        ...(runTransaction ? { runTransaction } : {}),
        ...activation,
        ...(isCarriedBy ? { isCarriedBy } : {}),
      };
      return claim;
    },
  };
}

export function attachRuntimeConfigWriteApplication<T extends object>(
  target: T,
  application: RuntimeConfigWriteApplication | undefined,
): T {
  if (application) {
    runtimeConfigWriteApplications.set(target, application);
  }
  return target;
}

/** Attaches post-commit bookkeeping that runs after persistence and before reload notification. */
export function attachConfigWriteAfterCommit<T extends object>(
  target: T,
  afterCommit: (() => void | Promise<void>) | undefined,
): T {
  if (!afterCommit) {
    return target;
  }
  const existing = configWriteAfterCommits.get(target);
  configWriteAfterCommits.set(
    target,
    existing
      ? async () => {
          await existing();
          await afterCommit();
        }
      : afterCommit,
  );
  return target;
}

/** Returns private post-commit bookkeeping attached to a config write options carrier. */
export function getConfigWriteAfterCommit(
  target: object | undefined,
): (() => void | Promise<void>) | undefined {
  return target ? configWriteAfterCommits.get(target) : undefined;
}

export function copyRuntimeConfigWriteApplication<T extends object>(
  source: object | undefined,
  target: T,
): T {
  attachConfigWriteAfterCommit(target, getConfigWriteAfterCommit(source));
  return attachRuntimeConfigWriteApplication(
    target,
    source ? runtimeConfigWriteApplications.get(source) : undefined,
  );
}

export function getRuntimeConfigWriteApplication(
  target: object,
): RuntimeConfigWriteApplication | undefined {
  return runtimeConfigWriteApplications.get(target);
}

export function createDeferredCommittedWriteNotification(
  writeOptions: object | undefined,
  notify: () => void,
) {
  const afterCommit = getConfigWriteAfterCommit(writeOptions);
  let pending = false;
  return {
    notifyCommittedWrite: afterCommit
      ? () => {
          pending = true;
        }
      : notify,
    flush: async () => {
      if (!pending) {
        return;
      }
      try {
        await afterCommit?.();
      } finally {
        notify();
      }
    },
  };
}

export function publishRuntimeConfigWrite(params: {
  configPath: string;
  snapshot: ConfigFileSnapshot;
  sourceConfig: OpenClawConfig;
  previousSourceConfig: OpenClawConfig;
  writtenSourceConfig: OpenClawConfig;
  runtimeConfig: OpenClawConfig;
  persistedHash: string;
  deferRuntimeActivation: boolean;
  preparedCandidates: ReadonlyMap<symbol, RuntimeConfigWritePreparedCandidate>;
  writeOptions?: ConfigWriteOptions;
  afterWrite?: ConfigWriteAfterWrite;
}): void {
  const runtimeConfig = params.deferRuntimeActivation
    ? params.runtimeConfig
    : getRuntimeConfigSnapshot();
  if (!runtimeConfig) {
    return;
  }
  const application = params.writeOptions && getRuntimeConfigWriteApplication(params.writeOptions);
  const afterWrite = params.afterWrite ?? params.writeOptions?.afterWrite;
  const refresh = params.writeOptions?.runtimeRefresh;
  if (
    (!afterWrite || afterWrite.mode === "auto") &&
    !refresh?.includeAuthStoreRefs &&
    !refresh?.requireImmediateApplication
  ) {
    application?.recordConfigChange(params.previousSourceConfig, params.writtenSourceConfig);
  }
  const preparedCandidatesByOwner = new Map(
    [...params.preparedCandidates].map(([ownerId, candidate]) => [
      ownerId,
      {
        ...candidate,
        runtimeConfig:
          candidate.reapplyRuntimeOverlays?.(params.runtimeConfig) ?? candidate.runtimeConfig,
        compareConfig:
          candidate.reapplyCompareOverlays?.(params.sourceConfig) ?? candidate.compareConfig,
      },
    ]),
  );
  const publishedMetadata = getRuntimeConfigSnapshotMetadata();
  const metadata =
    runtimeConfig === getRuntimeConfigSnapshot() && publishedMetadata
      ? publishedMetadata
      : {
          revision: publishedMetadata?.revision ?? 0,
          fingerprint: hashRuntimeConfigValue(runtimeConfig),
          sourceFingerprint: hashRuntimeConfigValue(params.sourceConfig),
        };
  const runtimeRefresh = { ...params.writeOptions?.runtimeRefresh };
  delete runtimeRefresh.assertPreflightCurrent;
  delete runtimeRefresh.prepareSecrets;
  notifyRuntimeConfigWriteListeners(
    copyRuntimeConfigWriteApplication(params.writeOptions, {
      configPath: params.configPath,
      snapshot: params.snapshot,
      sourceConfig: params.sourceConfig,
      runtimeConfig,
      persistedHash: params.persistedHash,
      revision: metadata.revision,
      fingerprint: metadata.fingerprint,
      sourceFingerprint: metadata.sourceFingerprint,
      afterWrite: params.afterWrite ?? params.writeOptions?.afterWrite,
      ...(params.writeOptions?.runtimeRefresh ? { runtimeRefresh } : {}),
      ...(preparedCandidatesByOwner.size > 0 ? { preparedCandidatesByOwner } : {}),
    }),
  );
}
