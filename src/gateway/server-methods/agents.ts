import { normalizeOptionalString as resolveOptionalStringParam } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  validateAgentsCreateParams,
  validateAgentsRestoreManyParams,
  validateAgentsDeleteParams,
  validateAgentsDetachParams,
  validateAgentsDetachManyParams,
  validateAgentsUpdateParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { validateAgentIdInput } from "../../agents/agent-create.js";
import { AgentSharedStoreOwnerError } from "../../agents/agent-delete-databases.js";
import { resolveAgentIdForDeletion } from "../../agents/agent-delete-safety.js";
import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import {
  createAgentIdentityConfig,
  normalizeIdentityForFile,
  sanitizeAgentIdentityLine,
} from "../../agents/identity-file.js";
import { resolveAgentIdentity } from "../../agents/identity.js";
import { getAgentWorkspaceAccess } from "../../agents/workspace-access.js";
import { DEFAULT_IDENTITY_FILENAME, ensureAgentWorkspace } from "../../agents/workspace.js";
import { applyAgentConfig } from "../../commands/agents.config.js";
import {
  AgentDeletionTargetsPendingError,
  assertAgentDeletionTargetsUnchanged,
} from "../../config/agent-workspace-roster-transition.js";
import { resolveAgentMainSessionKey } from "../../config/sessions/main-session.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { runWithGatewayDetachedWorkContinuation } from "../../process/gateway-work-admission.js";
import { normalizeAgentIdSelectorStrict } from "../../routing/session-key.js";
import { AgentDeletionPendingError } from "../../sessions/session-agent-work-admission-error.js";
import { resolveUserPath } from "../../utils.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import { reviveAgentDatabasesAfterConfigCommit } from "../server-reload-agent-databases.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { startSlowRequestDiagnostics } from "../slow-request-diagnostics.js";
import { captureGatewayClientUploadCommitGuard } from "../upload-policy.js";
import { createAgentConfigApplication } from "./agent-config-application.js";
import { agentAvatarGenerateHandler } from "./agents-avatar.js";
import {
  AgentConfigPreconditionError,
  AgentModelSelectionError,
  AgentRosterRestoreError,
  createAgentConfigEntry,
  isConfiguredAgent,
  isImplicitAgentModelUpdate,
  updateAgentConfigEntry,
  validateAgentModelSelectionUpdate,
} from "./agents-config-mutations.js";
import { deleteGatewayAgent } from "./agents-delete.js";
import { detachGatewayAgents } from "./agents-detach-batch.js";
import {
  agentFileHandlers,
  buildIdentityMarkdownOrRespondUnsafe,
  writeWorkspaceFileOrRespond,
} from "./agents-files.js";
import {
  prepareAgentOnboarding,
  completeAgentOnboarding,
  startAgentOnboardingConversation,
  type PreparedAgentOnboarding,
} from "./agents-onboarding.js";
import { AgentSharedAuthStoreOwnerError } from "./agents-removal-prepare.js";
import {
  prepareRetainedPostgresRoster,
  restoreRetainedPostgresRoster,
} from "./agents-restore-many.js";
import {
  captureLocalStateMutationGuard,
  localStateOwnerChangedError,
} from "./local-state-owner.js";
import type { GatewayRequestHandler, GatewayRequestHandlers, RespondFn } from "./types.js";
import { assertValidParams, defineValidatedGatewayHandler } from "./validation.js";

function respondAgentNotFound(respond: RespondFn, agentId: string): void {
  respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `agent "${agentId}" not found`));
}

function createAgentConfigApplication(respond: RespondFn, allowDeferredAcknowledgement = false) {
  const application = createRuntimeConfigWriteApplication(
    captureGatewayRootWorkAdmissionContinuationScope()?.run,
    { allowDeferredAcknowledgement },
  );
  return {
    attach: <T extends object>(options: T) =>
      attachRuntimeConfigWriteApplication(options, application),
    confirm: async (onUnconfirmed?: (message: string) => void) => {
      const outcome = application.claimed ? await application.result : "unclaimed";
      if (outcome === "applied") {
        return true;
      }
      let failure;
      if (typeof outcome === "object") {
        const deferred = {
          ...outcome,
          reason: redactToolDetail(outcome.reason),
          appliesWhen: redactToolDetail(outcome.appliesWhen),
        };
        failure = errorShape(
          ErrorCodes.UNAVAILABLE,
          `Agent configuration saved but deferred: ${deferred.reason} ${deferred.appliesWhen}`,
          { details: { application: deferred } },
        );
      } else {
        failure = errorShape(
          ErrorCodes.UNAVAILABLE,
          `Agent configuration was saved but its application to the active Gateway was not confirmed (${outcome}); run config.get, then apply the saved config or restart the Gateway.`,
        );
      }
      if (onUnconfirmed) {
        onUnconfirmed(failure.message);
      } else {
        respond(false, undefined, failure);
      }
      return false;
    },
  };
}

function respondAgentRemovalError(error: unknown, respond: RespondFn) {
  if (error instanceof AgentDeletionPendingError) {
    respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, error.message));
    return;
  }
  if (
    error instanceof AgentSharedAuthStoreOwnerError ||
    error instanceof AgentSharedStoreOwnerError ||
    error instanceof AgentConfigPreconditionError
  ) {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, error.message));
    return;
  }
  throw error;
}

function createAgentRemovalHandler(detach: boolean): GatewayRequestHandler {
  return async ({ params, respond, context }) => {
    const method = detach ? "agents.detach" : "agents.delete";
    const validateParams: typeof validateAgentsDeleteParams = detach
      ? validateAgentsDetachParams
      : validateAgentsDeleteParams;
    if (!assertValidParams(params, validateParams, method, respond)) {
      return;
    }

    const agentId = resolveAgentIdForDeletion(params.agentId);
    if (!agentId) {
      respondAgentNotFound(respond, params.agentId);
      return;
    }

    const requestedDeleteFiles = detach ? false : (params.deleteFiles ?? true);
    const application = createAgentConfigApplication(respond);
    try {
      const result = await deleteGatewayAgent(agentId, requestedDeleteFiles, context, {
        writeOptions: application.attach({}),
        detach,
      });
      // Reload may need the mutation/deletion leases; wait only after they settle.
      if (!(await application.confirm())) {
        return;
      }
      if (result.purgeFailed || result.failed?.length) {
        const failures = result.failed?.map(({ path, reason }) => `${path}: ${reason}`) ?? [];
        if (result.purgeFailed) {
          failures.unshift("session-store cleanup failed");
        }
        respond(
          false,
          result,
          errorShape(
            ErrorCodes.UNAVAILABLE,
            `Agent "${agentId}" is no longer configured, but ${detach ? "detach" : "deletion"} cleanup is still pending: ${failures.join("; ")}. Resolve the cleanup failure, then retry ${method}.`,
          ),
        );
        return;
      }
      respond(true, result, undefined);
    } catch (error) {
      respondAgentRemovalError(error, respond);
    }
  };
}

export const agentsHandlers: GatewayRequestHandlers = {
  "agents.avatar.generate": agentAvatarGenerateHandler,
  "agents.restoreMany": defineValidatedGatewayHandler(
    "agents.restoreMany",
    validateAgentsRestoreManyParams,
    async (options) => {
      const { params, respond, context } = options;
      const application = createAgentConfigApplication(respond);
      const assertCurrent = () => {
        options.signal?.throwIfAborted();
        options.sessionMutationCommitGuard?.();
        if (options.hasCurrentClientAuthority?.() === false) {
          throw new AgentRosterRestoreError("Retained roster requester changed during admission.");
        }
      };
      try {
        const { agents, published } = await restoreRetainedPostgresRoster({
          agents: params.agents,
          assertCurrent,
          writeOptions: application.attach({}),
          warn: (message) => context.logGateway.warn(message),
        });
        if (published && !(await application.confirm())) {
          return;
        }
        const runtime = context.getRuntimeConfig();
        if (prepareRetainedPostgresRoster(runtime, params.agents).nextConfig !== runtime) {
          respond(
            false,
            undefined,
            errorShape(
              ErrorCodes.UNAVAILABLE,
              "Retained roster is saved but its Gateway application is pending.",
            ),
          );
          return;
        }
        respond(true, { ok: true, agents, reloadApplied: true }, undefined);
      } catch (error) {
        if (error instanceof SessionMutationAuthorizationChangedError) {
          respond(false, undefined, error.error);
          return;
        }
        if (error instanceof AgentRosterRestoreError) {
          respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, error.message));
          return;
        }
        throw error;
      }
    },
  ),
  "agents.create": async (options) => {
    const { params, respond, client, context } = options;
    using diagnostics = startSlowRequestDiagnostics<
      | "preflight"
      | "inference"
      | "persistAgent"
      | "reviveDatabases"
      | "applyConfig"
      | "createChat"
      | "response"
    >(context.logGateway, "slow agent create", "agents.create", "preflight");
    if (!assertValidParams(params, validateAgentsCreateParams, "agents.create", respond)) {
      return;
    }

    let assertOwnerCurrent: (() => void) | undefined;
    try {
      assertOwnerCurrent = params.expectedOwnerId
        ? captureLocalStateMutationGuard(params.expectedOwnerId, options)
        : undefined;
    } catch (error) {
      respond(false, undefined, localStateOwnerChangedError(error));
      return;
    }
    let preparation: PreparedAgentOnboarding | undefined;
    if (params.onboarding) {
      const identity = validateAgentIdInput(params.agentId ?? params.name, {
        displayName: params.name,
      });
      if (!identity.ok) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, identity.message));
        return;
      }
      try {
        diagnostics?.mark("inference");
        preparation = await prepareAgentOnboarding(options, identity.agentId, params);
      } catch (error) {
        respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatErrorMessage(error)));
        return;
      }
    }
    const application = createAgentConfigApplication(respond, !preparation);
    try {
      diagnostics?.mark("persistAgent");
      const result = await createAgentConfigEntry(
        {
          name: params.name,
          ...(params.agentId ? { entry: { id: params.agentId, name: params.name } } : {}),
          workspace: params.workspace,
          model: params.model,
          emoji: params.emoji,
          avatar: params.avatar,
          beforePersistentApply: () => {
            assertOwnerCurrent?.();
            preparation?.assertAuthorityCurrent();
          },
          ...(preparation
            ? {
                expectedConfigHash: preparation.expectedConfigHash,
                assertBeforePublish: preparation.assertCurrent,
              }
            : {}),
          assertIdentityInputAllowed: captureGatewayClientUploadCommitGuard({
            method: "agents.create",
            requestParams: params,
            client,
            context,
          }),
          afterConfigCommit: async (agentId) => {
            diagnostics?.mark("reviveDatabases");
            await reviveAgentDatabasesAfterConfigCommit([agentId], (message) =>
              context.logGateway.warn(message),
            );
          },
        },
        application.attach({}),
      );
      if (result.status === "error") {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            result.message,
            result.reason === "invalid-workspace"
              ? { details: { mutationAccepted: false } }
              : undefined,
          ),
        );
        return;
      }
      diagnostics?.mark("applyConfig");
      let applicationError: string | undefined;
      const applied = await application.confirm(
        preparation
          ? (message) => {
              applicationError = message;
            }
          : undefined,
      );
      if (!applied && !preparation) {
        return;
      }
      if (applied) {
        diagnostics?.mark("createChat");
      }
      let onboarding = preparation
        ? applicationError
          ? {
              status: "error" as const,
              sessionKey: resolveAgentMainSessionKey({
                cfg: context.getRuntimeConfig(),
                agentId: result.agentId,
              }),
              error: applicationError,
            }
          : await completeAgentOnboarding(options, result.agentId)
        : undefined;
      let onboardingOperatorAuthority:
        | Awaited<ReturnType<typeof prepareGatewayOperatorRunAuthority>>
        | undefined;
      if (onboarding?.status === "completed" && client) {
        try {
          onboardingOperatorAuthority = await prepareGatewayOperatorRunAuthority({
            client,
            context,
            hasCurrentClientAuthority: options.hasCurrentClientAuthority,
          });
          if (!onboardingOperatorAuthority) {
            throw new Error("Could not retain operator authority for the agent's first turn.");
          }
        } catch (error) {
          onboarding = {
            status: "error",
            sessionKey: onboarding.sessionKey,
            error: formatErrorMessage(error),
          };
        }
      }
      diagnostics?.mark("response");
      respond(
        true,
        {
          ok: true,
          agentId: result.agentId,
          name: result.name,
          workspace: result.workspace,
          agentDir: result.agentDir,
          ...(result.model ? { model: result.model } : {}),
          ...(onboarding ? { onboarding } : {}),
        },
        undefined,
      );
      if (onboarding?.status === "completed" && (!client || onboardingOperatorAuthority)) {
        const onboardingOptions =
          client && onboardingOperatorAuthority
            ? {
                ...options,
                client: {
                  ...client,
                  internal: {
                    ...client.internal,
                    operatorRunAuthority: onboardingOperatorAuthority.authority,
                  },
                },
              }
            : options;
        void runWithGatewayDetachedWorkContinuation(async () => {
          try {
            await startAgentOnboardingConversation(
              onboardingOptions,
              result.agentId,
              onboarding.sessionKey,
            );
          } finally {
            onboardingOperatorAuthority?.release();
          }
        }, "agents:create-onboarding").catch((error: unknown) => {
          context.logGateway.warn(
            `could not start onboarding for agent ${result.agentId}: ${formatErrorMessage(error)}`,
          );
        });
      }
    } catch (error) {
      if (error instanceof SessionMutationAuthorizationChangedError) {
        respond(false, undefined, error.error);
        return;
      }
      throw error;
    }
  },
  "agents.update": async ({ params, respond, context, client }) => {
    if (!assertValidParams(params, validateAgentsUpdateParams, "agents.update", respond)) {
      return;
    }

    const assertUploadCurrent = captureGatewayClientUploadCommitGuard({
      method: "agents.update",
      requestParams: params,
      client,
      context,
    });
    let identityPublished = false;
    const assertUploadAllowed = () => {
      if (!identityPublished) {
        assertUploadCurrent?.();
      }
    };
    const cfg = context.getRuntimeConfig();
    const normalized = normalizeAgentIdSelectorStrict(params.agentId);
    if (!normalized.ok) {
      respondAgentNotFound(respond, params.agentId);
      return;
    }
    const agentId = normalized.value;
    const workspace = resolveOptionalStringParam(params.workspace);
    const workspaceDir = workspace ? resolveUserPath(workspace) : undefined;

    const model = params.model === null ? null : resolveOptionalStringParam(params.model);

    const name = resolveOptionalStringParam(params.name);
    const safeName = name ? sanitizeAgentIdentityLine(name) : undefined;

    const identity = createAgentIdentityConfig({
      name: safeName,
      emoji: params.emoji,
      avatar: params.avatar,
    });
    const hasIdentityFields = Boolean(identity);

    const agentConfigUpdate: Parameters<typeof updateAgentConfigEntry>[0] = {
      agentId,
      ...(safeName ? { name: safeName } : {}),
      ...(workspaceDir ? { workspace: workspaceDir } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(params.agentRuntime ? { agentRuntime: params.agentRuntime } : {}),
      ...(identity ? { identity } : {}),
    };
    const selectionError = validateAgentModelSelectionUpdate(params);
    if (selectionError) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, selectionError));
      return;
    }
    const configured = isConfiguredAgent(cfg, agentId);
    if (!configured && !isImplicitAgentModelUpdate(cfg, agentConfigUpdate)) {
      respondAgentNotFound(respond, agentId);
      return;
    }
    const nextConfig = configured ? applyAgentConfig(cfg, agentConfigUpdate) : cfg;
    const application = createAgentConfigApplication(respond);

    try {
      let ensuredWorkspace: Awaited<ReturnType<typeof ensureAgentWorkspace>> | undefined;
      if (workspaceDir) {
        await assertAgentDeletionTargetsUnchanged(cfg, nextConfig);
        const skipBootstrap = Boolean(nextConfig.agents?.defaults?.skipBootstrap);
        ensuredWorkspace = await ensureAgentWorkspace({
          dir: workspaceDir,
          guard: { assertHost: assertUploadAllowed },
          ensureBootstrapFiles: !skipBootstrap,
          skipOptionalBootstrapFiles: nextConfig.agents?.defaults?.skipOptionalBootstrapFiles,
        });
      }

      const persistedIdentity = normalizeIdentityForFile(resolveAgentIdentity(nextConfig, agentId));
      if (persistedIdentity && (workspaceDir || hasIdentityFields)) {
        const identityWorkspaceDir = resolveAgentWorkspaceDir(nextConfig, agentId);
        const previousWorkspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
        const fallbackWorkspaceDir =
          workspaceDir && identityWorkspaceDir !== previousWorkspaceDir
            ? previousWorkspaceDir
            : undefined;
        const workspaceAccess = [
          identityWorkspaceDir,
          ...(fallbackWorkspaceDir ? [fallbackWorkspaceDir] : []),
        ].map((dir) => [dir, getAgentWorkspaceAccess(dir)] as const);
        const assertWorkspaceAccessCurrent = () => {
          assertUploadAllowed?.();
          for (const [dir, access] of workspaceAccess) {
            if (getAgentWorkspaceAccess(dir) !== access) {
              throw new Error("Workspace access changed while updating Agent identity");
            }
          }
        };
        const identityContent = await buildIdentityMarkdownOrRespondUnsafe({
          respond,
          workspaceDir: identityWorkspaceDir,
          identity: persistedIdentity,
          fallbackWorkspaceDir,
          preferFallbackWorkspaceContent:
            Boolean(fallbackWorkspaceDir) && ensuredWorkspace?.identityPathCreated === true,
        });
        if (identityContent === null) {
          return;
        }
        assertWorkspaceAccessCurrent();
        if (
          !(await writeWorkspaceFileOrRespond({
            respond,
            workspaceDir: identityWorkspaceDir,
            name: DEFAULT_IDENTITY_FILENAME,
            content: identityContent,
            assertCurrent: assertWorkspaceAccessCurrent,
          }))
        ) {
          return;
        }
        identityPublished = true;
        assertWorkspaceAccessCurrent();
      }

      await updateAgentConfigEntry(
        { ...agentConfigUpdate, assertCurrent: assertUploadAllowed },
        application.attach({}),
      );
    } catch (error) {
      if (error instanceof SessionMutationAuthorizationChangedError) {
        respond(false, undefined, error.error);
        return;
      }
      if (error instanceof AgentConfigPreconditionError) {
        respondAgentNotFound(respond, agentId);
        return;
      }
      if (
        error instanceof AgentModelSelectionError ||
        error instanceof AgentDeletionTargetsPendingError
      ) {
        respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, error.message));
        return;
      }
      throw error;
    }

    if (await application.confirm()) {
      respond(true, { ok: true, agentId }, undefined);
    }
  },
  "agents.delete": createAgentRemovalHandler(false),
  "agents.detach": createAgentRemovalHandler(true),
  "agents.detachMany": defineValidatedGatewayHandler(
    "agents.detachMany",
    validateAgentsDetachManyParams,
    async ({ params, respond, context }) => {
      const agentIds: string[] = [];
      for (const id of params.agentIds) {
        const normalized = normalizeAgentIdSelectorStrict(id);
        if (!normalized.ok || normalized.value !== id) {
          respondAgentNotFound(respond, id);
          return;
        }
        agentIds.push(normalized.value);
      }
      const application = createAgentConfigApplication(respond);
      try {
        const { results, configWritten } = await detachGatewayAgents(
          agentIds,
          context,
          application.attach({}),
        );
        if (!configWritten || (await application.confirm())) {
          respond(true, { ok: true, results }, undefined);
        }
      } catch (error) {
        respondAgentRemovalError(error, respond);
      }
    },
  ),
  ...agentFileHandlers,
};
