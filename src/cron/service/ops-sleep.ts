import { runOpenClawStateWorkerOperation } from "../../state/openclaw-state-worker-store.js";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import { getCronJobsStoreRevision } from "../store.js";
import { hasCanonicalCronDeliveryMode } from "../store/delivery-codec.js";
import { createCronScheduledRunId } from "../store/run-request-id.js";
import {
  computeJobNextRunAtMs,
  hasActiveCronRun,
  hasScheduledNextRunAtMs,
  isJobEnabled,
  isSuppressedBackgroundHeartbeatJob,
  isTimeScheduledJob,
} from "./jobs-scheduling.js";
import { locked } from "./locked.js";
import { resolveCurrentDefaultAgentId } from "./ops-shared.js";
import { skipCronJobsWithoutOwners } from "./run-owner.js";
import { adoptCronRunRequests, drainCronRunQueue } from "./run-queue.js";
import { applyCronRuntimeRowsToState } from "./runtime-publication.js";
import { refreshCronScheduler } from "./scheduler-actor.js";
import { prepareCronServiceStore, type CronServiceState } from "./state.js";
import {
  captureCronServiceMutationSource,
  ensureLoaded,
  noteLoadedCronStoreCommit,
} from "./store.js";

export type CronReconcileAfterSleepParams = {
  sleptAtMs: number;
  wokeAtMs: number;
  skipSuppressedHeartbeats?: boolean;
};

export type CronReconcileAfterSleepResult = {
  reconciled: true;
  dueJobsEnqueued: number;
  nextScheduledWakeAt: number | null;
};

export async function reconcileAfterSleep(
  state: CronServiceState,
  params: CronReconcileAfterSleepParams,
): Promise<CronReconcileAfterSleepResult> {
  const skipSuppressedHeartbeats = params.skipSuppressedHeartbeats !== false;
  const wokeAtMs = params.wokeAtMs;
  let dueJobsEnqueued = 0;
  let nextScheduledWakeAt: number | null = null;

  await locked(state, async () => {
    const preparation = prepareCronServiceStore(state);
    if (preparation) {
      await preparation;
    }
    await ensureLoaded(state, { forceReload: true });
    if (state.stopped) {
      return;
    }

    const source = captureCronServiceMutationSource(state);
    if (skipSuppressedHeartbeats) {
      const hasSuppressedHeartbeats = (state.store?.jobs ?? []).some(
        (job) =>
          isJobEnabled(job) &&
          isTimeScheduledJob(job) &&
          !hasActiveCronRun(job, false) &&
          isSuppressedBackgroundHeartbeatJob(job) &&
          hasScheduledNextRunAtMs(job.state.nextRunAtMs) &&
          job.state.nextRunAtMs <= wokeAtMs,
      );
      if (hasSuppressedHeartbeats) {
        const observedRevision = getCronJobsStoreRevision(source.storeKey);
        const fastForwarded = await runOpenClawStateWorkerOperation(source.context, (scope) =>
          scope.execute({
            type: "cron.scheduleUnowned",
            input: {
              storeKey: source.storeKey,
              options: {
                skipSuppressedHeartbeatsBeforeMs: wokeAtMs,
                recomputeExpired: false,
                repairFutureCronNextRunAtMs: false,
              },
              snapshot: { nowMs: wokeAtMs },
            },
          }),
        );
        if (fastForwarded.outcome.jobs.length > 0) {
          applyCronRuntimeRowsToState(state, fastForwarded.outcome.jobs);
          noteLoadedCronStoreCommit(state, observedRevision);
        }
      }
    }

    const enqueuedJobIds = new Set<string>();
    const dueJobs = (state.store?.jobs ?? []).filter((job) => {
      if (
        !isJobEnabled(job) ||
        !isTimeScheduledJob(job) ||
        !hasCanonicalCronDeliveryMode(job.delivery) ||
        hasActiveCronRun(job, false) ||
        job.openClawIdSuspension
      ) {
        return false;
      }
      if (!hasScheduledNextRunAtMs(job.state.nextRunAtMs) || job.state.nextRunAtMs > wokeAtMs) {
        return false;
      }
      if (
        job.state.admissionDeferred !== undefined &&
        job.state.admissionDeferred.retryAtMs > wokeAtMs
      ) {
        return false;
      }
      return true;
    });

    if (dueJobs.length > 0 && state.deps.cronEnabled && !state.stopped) {
      const candidates = await skipCronJobsWithoutOwners(state, dueJobs, wokeAtMs, { source });
      const requestCandidates = candidates.filter((job) =>
        hasScheduledNextRunAtMs(job.state.nextRunAtMs),
      );
      if (requestCandidates.length > 0) {
        const observedRevision = getCronJobsStoreRevision(source.storeKey);
        const requested = await runOpenClawStateWorkerOperation(source.context, (scope) =>
          scope.execute({
            type: "cron.requestRuns",
            input: {
              storeKey: source.storeKey,
              nowMs: wokeAtMs,
              defaultAgentId: resolveCurrentDefaultAgentId(state),
              requests: requestCandidates.map((job) => ({
                mode: "scheduled" as const,
                jobId: job.id,
                configRevision: resolveCronJobConfigRevision(job),
                scheduledSlotMs: job.state.nextRunAtMs!,
                receiptId: createCronScheduledRunId(
                  source.storeKey,
                  job.id,
                  job.state.nextRunAtMs!,
                ),
              })),
            },
          }),
        );
        const accepted = adoptCronRunRequests(
          state,
          requested.accepted,
          { source: "scheduled", scheduleOwnershipAtMs: wokeAtMs },
          source.context,
          state.lifecycleGeneration,
        );
        if (accepted.length > 0) {
          applyCronRuntimeRowsToState(
            state,
            accepted.map(({ job }) => job),
          );
          noteLoadedCronStoreCommit(state, observedRevision);
          for (const entry of accepted) {
            enqueuedJobIds.add(entry.job.id);
          }
          dueJobsEnqueued = accepted.length;
        }
      }
    }

    if (state.schedulerStarted && !state.stopped) {
      refreshCronScheduler(state);
    }

    let nextWake: number | undefined;
    for (const job of state.store?.jobs ?? []) {
      if (
        !isJobEnabled(job) ||
        !isTimeScheduledJob(job) ||
        !hasCanonicalCronDeliveryMode(job.delivery)
      ) {
        continue;
      }
      if (enqueuedJobIds.has(job.id)) {
        const futureNext = computeJobNextRunAtMs(job, wokeAtMs);
        if (futureNext !== undefined && futureNext > wokeAtMs) {
          nextWake = Math.min(nextWake ?? Infinity, futureNext);
        }
        continue;
      }
      if (hasScheduledNextRunAtMs(job.state.nextRunAtMs)) {
        const candidate = Math.max(
          job.state.nextRunAtMs,
          job.state.admissionDeferred?.retryAtMs ?? 0,
        );
        nextWake = Math.min(nextWake ?? Infinity, candidate);
      }
    }
    nextScheduledWakeAt = nextWake ?? null;
  });

  if (dueJobsEnqueued > 0 && !state.stopped && !state.schedulingPaused) {
    await drainCronRunQueue(state);
  }

  return {
    reconciled: true,
    dueJobsEnqueued,
    nextScheduledWakeAt,
  };
}
