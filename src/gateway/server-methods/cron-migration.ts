import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import {
  CRON_MIGRATION_OPERATION_ID_PATTERN,
  parseCronMigrationSnapshot,
} from "../../cron/migration-snapshot.js";
import type { CronMigrationRequest } from "../../cron/migration.types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { operatorScopeSatisfied } from "../../shared/operator-scope-compat.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import { readCronCallerScope } from "./cron-caller-scope.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandler } from "./types.js";

const REQUEST_KEYS = new Set([
  "operationId",
  "phase",
  "agentIds",
  "snapshot",
  "retainNonportable",
  "targetRequesterProfileId",
]);

function parseRequest(
  value: unknown,
): CronMigrationRequest | { operationId: string; phase: "stage-requester" } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid cron migration request");
  }
  // SAFETY: the guard above established a non-null, non-array object.
  const p = value as Record<string, unknown>;
  if (p.phase === "stage-requester") {
    if (
      typeof p.operationId !== "string" ||
      !CRON_MIGRATION_OPERATION_ID_PATTERN.test(p.operationId) ||
      Object.keys(p).some((key) => key !== "operationId" && key !== "phase")
    ) {
      throw new Error("Invalid cron migration request");
    }
    return { operationId: p.operationId, phase: p.phase };
  }
  if (
    Object.keys(p).some((key) => !REQUEST_KEYS.has(key)) ||
    typeof p.operationId !== "string" ||
    typeof p.phase !== "string" ||
    !["checkpoint", "hold", "export", "stage", "activate", "resume", "retire", "abort"].includes(
      p.phase,
    ) ||
    (p.agentIds !== undefined &&
      (!Array.isArray(p.agentIds) || p.agentIds.some((id) => typeof id !== "string"))) ||
    (["checkpoint", "hold", "stage"].includes(p.phase) && p.agentIds === undefined) ||
    (p.snapshot !== undefined && p.phase !== "stage") ||
    (p.retainNonportable !== undefined &&
      (typeof p.retainNonportable !== "boolean" ||
        !["checkpoint", "hold", "export", "stage"].includes(p.phase))) ||
    (p.targetRequesterProfileId !== undefined &&
      (p.phase !== "export" ||
        p.retainNonportable !== true ||
        (p.targetRequesterProfileId !== null &&
          (typeof p.targetRequesterProfileId !== "string" ||
            !p.targetRequesterProfileId.trim() ||
            p.targetRequesterProfileId.length > 512))))
  ) {
    throw new Error("Invalid cron migration request");
  }
  const snapshot = p.snapshot === undefined ? undefined : parseCronMigrationSnapshot(p.snapshot);
  // SAFETY: every key, the phase literal, agentIds, the flag, and the snapshot were validated above.
  return { ...(p as Omit<CronMigrationRequest, "snapshot">), ...(snapshot ? { snapshot } : {}) };
}

export const handleCronMigration: GatewayRequestHandler = async (options) => {
  const { params, respond, context, client, hasCurrentClientAuthority } = options;
  try {
    if (readCronCallerScope(client)) {
      throw new Error("Cron migration requires an unscoped operator");
    }
    const request = parseRequest(params);
    const authority = readGatewayRequestMutationAuthority(options);
    const assertCurrent = () => {
      if (hasCurrentClientAuthority?.() === false) {
        throw new Error("Cron migration caller authority expired");
      }
      authority.assertCurrent();
    };
    assertCurrent();
    const gatewayJobs =
      request.phase === "stage"
        ? request.snapshot?.jobs.filter((job) => job.accessSource?.kind === "gateway")
        : undefined;
    const captured =
      request.phase === "stage-requester" || gatewayJobs?.length
        ? await prepareGatewayOperatorRunAuthority({ client, context, hasCurrentClientAuthority })
        : undefined;
    try {
      const guard = () => {
        assertCurrent();
        captured?.authority.signal?.throwIfAborted();
      };
      guard();
      const stageRequesterProfileId =
        captured && operatorScopeSatisfied("operator.cron", captured.authority.scopes)
          ? (captured.authority.profileId ?? null)
          : null;
      if (request.phase === "stage-requester") {
        respond(
          true,
          { ...request, agentIds: [], drained: true, stageRequesterProfileId },
          undefined,
        );
        return;
      }
      if (
        gatewayJobs?.some(
          (job) => !stageRequesterProfileId || job.ownerProfileId !== stageRequesterProfileId,
        )
      ) {
        throw new Error("Cron migration requires the same gateway owner on the target");
      }
      respond(true, await context.cron.migration(request, guard), undefined);
    } finally {
      captured?.release();
    }
  } catch (error) {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, formatErrorMessage(error)));
  }
};
