import path from "node:path";
import { buildPluginConfigSchema, type OpenClawPluginConfigSchema } from "openclaw/plugin-sdk/core";
import {
  formatPluginConfigIssue,
  mapPluginConfigIssues,
} from "openclaw/plugin-sdk/extension-shared";
import { MAX_TIMER_TIMEOUT_SECONDS } from "openclaw/plugin-sdk/number-runtime";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { z } from "zod";

type ProducedOpenShellPluginConfig = ReturnType<typeof resolveOpenShellPluginConfig>;
type OptionalOpenShellFields =
  | "gateway"
  | "gatewayEndpoint"
  | "workspace"
  | "policy"
  | "requireIsolatedWorkspace"
  | "agentOverrides";
export type ResolvedOpenShellPluginConfig = Omit<
  ProducedOpenShellPluginConfig,
  OptionalOpenShellFields
> &
  Partial<Pick<ProducedOpenShellPluginConfig, OptionalOpenShellFields>>;

export type OpenShellAgentOverrideConfig = z.infer<typeof OpenShellAgentOverrideSchema>;
export type OpenShellPlacementMetadata = z.infer<typeof OpenShellPlacementMetadataSchema>;

const DEFAULT_COMMAND = "openshell";
const DEFAULT_MODE = "mirror";
const DEFAULT_SOURCE = "openclaw";
const DEFAULT_REMOTE_WORKSPACE_DIR = "/sandbox";
const DEFAULT_REMOTE_AGENT_WORKSPACE_DIR = "/agent";
const DEFAULT_TIMEOUT_MS = 120_000;
const OPEN_SHELL_MANAGED_REMOTE_PATH = /^\/(?:sandbox|agent)(?:\/|$)/;

const nonEmptyTrimmedString = (message: string) =>
  z.string({ error: message }).trim().min(1, { error: message });

const openShellManagedRemotePath = (fieldName: string) =>
  nonEmptyTrimmedString(`${fieldName} must be a non-empty string`)
    .regex(OPEN_SHELL_MANAGED_REMOTE_PATH, {
      error: (issue) =>
        String(issue.input).startsWith("/")
          ? `OpenShell ${fieldName} must stay under /sandbox or /agent`
          : `OpenShell ${fieldName} must be absolute`,
    })
    .refine((value) => OPEN_SHELL_MANAGED_REMOTE_PATH.test(path.posix.normalize(value)), {
      error: `OpenShell ${fieldName} must stay under /sandbox or /agent`,
    });

const openShellWorkspaceName = z
  .string({ error: "workspace must be a valid OpenShell workspace name" })
  .trim()
  .min(1, { error: "workspace must be a valid OpenShell workspace name" })
  .max(19, { error: "workspace must be at most 19 characters" })
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, {
    error:
      "workspace must contain lowercase alphanumeric characters or single hyphens and must not start or end with a hyphen",
  });

const openShellModeSchema = z.enum(["mirror", "remote"], {
  error: "mode must be one of mirror, remote",
});

const openShellProvidersSchema = z.array(
  z.string({ error: "providers must be an array of strings" }).trim().min(1, {
    error: "providers must be an array of strings",
  }),
  {
    error: "providers must be an array of strings",
  },
);

const openShellAgentIdKey = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, {
    error: "agentOverrides keys must be valid agent IDs",
  });

const OpenShellAgentOverrideSchema = z.strictObject({
  gateway: nonEmptyTrimmedString("gateway must be a non-empty string").optional(),
  gatewayEndpoint: nonEmptyTrimmedString("gatewayEndpoint must be a non-empty string").optional(),
  workspace: openShellWorkspaceName.optional(),
  from: nonEmptyTrimmedString("from must be a non-empty string").optional(),
  policy: nonEmptyTrimmedString("policy must be a non-empty string").optional(),
  providers: openShellProvidersSchema.optional(),
  autoProviders: z.boolean({ error: "autoProviders must be a boolean" }).optional(),
  mode: openShellModeSchema.optional(),
});

const OpenShellPlacementMetadataSchema = z.strictObject({
  workspace: openShellWorkspaceName.optional(),
  gateway: nonEmptyTrimmedString("gateway must be a non-empty string").optional(),
  gatewayEndpoint: nonEmptyTrimmedString("gatewayEndpoint must be a non-empty string").optional(),
});

const OpenShellWorkerConfigSchema = z.strictObject({
  agentWorkspace: z
    .strictObject({
      agentId: z
        .string()
        .trim()
        .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
      remoteRoot: openShellManagedRemotePath("worker.agentWorkspace.remoteRoot").refine(
        (value) =>
          path.posix.normalize(value) === value &&
          !["/sandbox", "/agent"].includes(value) &&
          !["\\", "\0", "*", "?", "[", "]", "{", "}", "!", "(", ")"].some((part) =>
            value.includes(part),
          ),
        "worker.agentWorkspace.remoteRoot must be a normalized directory below /sandbox or /agent without glob characters",
      ),
    })
    .optional(),
  nodeCommand: nonEmptyTrimmedString("worker.nodeCommand must be a non-empty string").default(
    "openclaw",
  ),
  nodeExecutable: nonEmptyTrimmedString("worker.nodeExecutable must be a non-empty string").default(
    "node",
  ),
  stateDir: openShellManagedRemotePath("worker.stateDir").default("/sandbox/.openclaw-node"),
  model: z.strictObject({
    provider: z
      .string()
      .trim()
      .min(1)
      .regex(/^[a-z0-9][a-z0-9_-]*$/),
    id: z.string().trim().min(1),
    api: z.enum(["openai-completions", "openai-responses", "anthropic-messages"]),
    baseUrl: z.url().refine((value) => {
      const url = new URL(value);
      return (
        url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash
      );
    }, "worker.model.baseUrl must be an HTTPS endpoint without credentials, query, or fragment"),
    credentialEnv: z
      .string()
      .regex(
        /^(?!NODE_|OPENCLAW_|OPENSHELL_|PATH$|HOME$|TMPDIR$|TMP$|TEMP$|LANG$|TZ$)[A-Z][A-Z0-9_]*$/,
        "Use a dedicated model credential environment variable, not a runtime control variable",
      ),
    contextWindow: z.number().int().positive(),
    maxTokens: z.number().int().positive(),
    reasoning: z.boolean().default(false),
    input: z
      .array(z.enum(["text", "image"]))
      .min(1)
      .default(["text"]),
  }),
});

const OpenShellPluginConfigSchema = z
  .strictObject({
    worker: OpenShellWorkerConfigSchema.optional(),
    mode: openShellModeSchema.optional(),
    command: nonEmptyTrimmedString("command must be a non-empty string").optional(),
    gateway: nonEmptyTrimmedString("gateway must be a non-empty string").optional(),
    gatewayEndpoint: nonEmptyTrimmedString("gatewayEndpoint must be a non-empty string").optional(),
    workspace: openShellWorkspaceName.optional(),
    from: nonEmptyTrimmedString("from must be a non-empty string").optional(),
    policy: nonEmptyTrimmedString("policy must be a non-empty string").optional(),
    providers: openShellProvidersSchema.optional(),
    gpu: z.boolean({ error: "gpu must be a boolean" }).optional(),
    autoProviders: z.boolean({ error: "autoProviders must be a boolean" }).optional(),
    requireIsolatedWorkspace: z
      .boolean({ error: "requireIsolatedWorkspace must be a boolean" })
      .optional(),
    agentOverrides: z
      .record(openShellAgentIdKey, OpenShellAgentOverrideSchema, {
        error: "agentOverrides must be an object keyed by agent ID",
      })
      .optional(),
    remoteWorkspaceDir: openShellManagedRemotePath("remoteWorkspaceDir").optional(),
    remoteAgentWorkspaceDir: openShellManagedRemotePath("remoteAgentWorkspaceDir").optional(),
    timeoutSeconds: z
      .number({
        error: `timeoutSeconds must be a number between 1 and ${MAX_TIMER_TIMEOUT_SECONDS}`,
      })
      .min(1, { error: "timeoutSeconds must be a number >= 1" })
      .max(MAX_TIMER_TIMEOUT_SECONDS, {
        error: `timeoutSeconds must be a number <= ${MAX_TIMER_TIMEOUT_SECONDS}`,
      })
      .optional(),
  })
  .superRefine((cfg, ctx) => {
    if (!cfg.requireIsolatedWorkspace) {
      return;
    }
    if (cfg.autoProviders === true) {
      ctx.addIssue({
        code: "custom",
        path: ["autoProviders"],
        message: "autoProviders cannot be true when requireIsolatedWorkspace is enabled",
      });
    }
    for (const [agentId, override] of Object.entries(cfg.agentOverrides ?? {})) {
      if (override.autoProviders === true) {
        ctx.addIssue({
          code: "custom",
          path: ["agentOverrides", agentId, "autoProviders"],
          message: "autoProviders cannot be true when requireIsolatedWorkspace is enabled",
        });
      }
      if (override.workspace === "default") {
        ctx.addIssue({
          code: "custom",
          path: ["agentOverrides", agentId, "workspace"],
          message: 'workspace cannot be "default" when requireIsolatedWorkspace is enabled',
        });
      }
    }
  });

function normalizeOpenShellRemotePath(value: string): string {
  const normalized = path.posix.normalize(value);
  if (!OPEN_SHELL_MANAGED_REMOTE_PATH.test(normalized)) {
    throw new Error(`OpenShell remote path must stay under /sandbox or /agent: ${value}`);
  }
  return normalized;
}

export function createOpenShellPluginConfigSchema(): OpenClawPluginConfigSchema {
  return buildPluginConfigSchema(OpenShellPluginConfigSchema, {
    safeParse(value) {
      if (value === undefined) {
        return { success: true, data: undefined };
      }
      const parsed = OpenShellPluginConfigSchema.safeParse(value);
      if (parsed.success) {
        return { success: true, data: parsed.data };
      }
      return {
        success: false,
        error: {
          issues: mapPluginConfigIssues(parsed.error.issues),
        },
      };
    },
  });
}

export function resolveOpenShellPluginConfig(value: unknown) {
  const parsed = OpenShellPluginConfigSchema.safeParse(value === undefined ? {} : value);
  if (!parsed.success) {
    const message = formatPluginConfigIssue(parsed.error.issues[0]);
    throw new Error(`Invalid openshell plugin config: ${message}`);
  }
  const cfg = parsed.data;
  const requireIsolatedWorkspace = cfg.requireIsolatedWorkspace ?? false;
  const agentOverrides = cfg.agentOverrides
    ? Object.fromEntries(
        Object.entries(cfg.agentOverrides).map(([agentId, override]) => [
          agentId,
          {
            ...override,
            ...(override.providers !== undefined
              ? { providers: [...new Set(override.providers)] }
              : {}),
          },
        ]),
      )
    : undefined;
  return {
    ...(cfg.worker ? { worker: cfg.worker } : {}),
    ...(requireIsolatedWorkspace ? { requireIsolatedWorkspace: true } : {}),
    ...(agentOverrides ? { agentOverrides } : {}),
    mode: cfg.mode ?? DEFAULT_MODE,
    command: cfg.command ?? DEFAULT_COMMAND,
    gateway: cfg.gateway,
    gatewayEndpoint: cfg.gatewayEndpoint,
    workspace: cfg.workspace,
    from: cfg.from ?? DEFAULT_SOURCE,
    policy: cfg.policy,
    providers: [...new Set(cfg.providers ?? [])],
    gpu: cfg.gpu ?? false,
    autoProviders: cfg.autoProviders ?? !requireIsolatedWorkspace,
    remoteWorkspaceDir: normalizeOpenShellRemotePath(
      cfg.remoteWorkspaceDir ?? DEFAULT_REMOTE_WORKSPACE_DIR,
    ),
    remoteAgentWorkspaceDir: normalizeOpenShellRemotePath(
      cfg.remoteAgentWorkspaceDir ?? DEFAULT_REMOTE_AGENT_WORKSPACE_DIR,
    ),
    timeoutMs:
      typeof cfg.timeoutSeconds === "number"
        ? Math.floor(cfg.timeoutSeconds * 1000)
        : DEFAULT_TIMEOUT_MS,
  };
}

export function resolveOpenShellPluginConfigForAgent(
  pluginConfig: ResolvedOpenShellPluginConfig,
  agentId?: string,
): ResolvedOpenShellPluginConfig {
  const requireIsolatedWorkspace = pluginConfig.requireIsolatedWorkspace === true;
  const normalizedAgentId = normalizeLowercaseStringOrEmpty(agentId);
  const overrides = pluginConfig.agentOverrides;
  const override =
    normalizedAgentId && overrides && Object.hasOwn(overrides, normalizedAgentId)
      ? overrides[normalizedAgentId]
      : undefined;
  if (requireIsolatedWorkspace) {
    if (pluginConfig.autoProviders === true || override?.autoProviders === true) {
      throw new Error(
        "OpenShell requireIsolatedWorkspace forbids autoProviders: true; configure explicit workspace providers instead.",
      );
    }
    if (!normalizedAgentId) {
      throw new Error(
        "OpenShell requireIsolatedWorkspace requires an explicit agentId with a non-default agentOverrides workspace.",
      );
    }
    if (!override?.workspace || override.workspace === "default") {
      throw new Error(
        `OpenShell requireIsolatedWorkspace requires an explicit non-default workspace in agentOverrides for agent "${normalizedAgentId}".`,
      );
    }
  }
  if (!override && !overrides) {
    return pluginConfig;
  }
  const { agentOverrides: _agentOverrides, ...baseConfig } = pluginConfig;
  if (!override) {
    return baseConfig;
  }
  return {
    ...baseConfig,
    gateway: override.gateway ?? baseConfig.gateway,
    gatewayEndpoint: override.gatewayEndpoint ?? baseConfig.gatewayEndpoint,
    workspace: override.workspace ?? baseConfig.workspace,
    from: override.from ?? baseConfig.from,
    policy: override.policy ?? baseConfig.policy,
    providers:
      override.providers !== undefined ? [...new Set(override.providers)] : baseConfig.providers,
    autoProviders: requireIsolatedWorkspace
      ? false
      : (override.autoProviders ?? baseConfig.autoProviders),
    mode: override.mode ?? baseConfig.mode,
  };
}

export function buildOpenShellBackendMetadata(
  config: Pick<ResolvedOpenShellPluginConfig, "workspace" | "gateway" | "gatewayEndpoint">,
): Record<string, string> | undefined {
  const metadata: Record<string, string> = {};
  if (config.workspace) {
    metadata.workspace = config.workspace;
  }
  if (config.gateway) {
    metadata.gateway = config.gateway;
  }
  if (config.gatewayEndpoint) {
    metadata.gatewayEndpoint = config.gatewayEndpoint;
  }
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

export function resolveOpenShellPlacementMetadata(
  metadata: Record<string, string> | undefined,
  options: { requireIsolatedWorkspace?: boolean; runtimeId?: string } = {},
): OpenShellPlacementMetadata | undefined {
  const runtimeLabel = options.runtimeId ? ` "${options.runtimeId}"` : "";
  const hasPlacement =
    metadata !== undefined &&
    (Object.hasOwn(metadata, "workspace") ||
      Object.hasOwn(metadata, "gateway") ||
      Object.hasOwn(metadata, "gatewayEndpoint"));
  if (!hasPlacement) {
    if (options.requireIsolatedWorkspace) {
      throw new Error(
        `OpenShell runtime${runtimeLabel} is missing persisted workspace placement metadata while requireIsolatedWorkspace is enabled.`,
      );
    }
    return undefined;
  }
  const parsed = OpenShellPlacementMetadataSchema.safeParse({
    ...(Object.hasOwn(metadata, "workspace") ? { workspace: metadata.workspace } : {}),
    ...(Object.hasOwn(metadata, "gateway") ? { gateway: metadata.gateway } : {}),
    ...(Object.hasOwn(metadata, "gatewayEndpoint")
      ? { gatewayEndpoint: metadata.gatewayEndpoint }
      : {}),
  });
  if (!parsed.success) {
    const message = formatPluginConfigIssue(parsed.error.issues[0]);
    throw new Error(`Invalid OpenShell runtime${runtimeLabel} placement metadata: ${message}`);
  }
  if (
    options.requireIsolatedWorkspace &&
    (!parsed.data.workspace || parsed.data.workspace === "default")
  ) {
    throw new Error(
      `OpenShell runtime${runtimeLabel} requires a non-default persisted workspace while requireIsolatedWorkspace is enabled.`,
    );
  }
  return parsed.data;
}
