import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/sandbox";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveOpenShellPluginConfig } from "./config.js";
import {
  cliMocks,
  createOpenShellSandboxBackendFactory,
  createOpenShellSandboxBackendManager,
  installOpenShellBackendMocks,
  resetOpenShellBackendMocks,
  sandboxMocks,
  uninstallOpenShellBackendMocks,
} from "./openshell-backend.test-support.js";
import { createOpenShellTestWorkspace } from "./openshell-fs.test-support.js";
import {
  createOpenShellBackendSandboxConfig,
  createOpenShellRuntimeEntryFixture,
  trustedOpenShellRuntimeOutput,
} from "./openshell.test-support.js";

describe("OpenShell multi-tenant workspace and image routing", () => {
  beforeAll(installOpenShellBackendMocks);
  afterAll(uninstallOpenShellBackendMocks);
  beforeEach(resetOpenShellBackendMocks);
  afterEach(() => vi.unstubAllEnvs());

  it("routes per-agent workspace, --from image, policy, providers, and returns placement metadata", async () => {
    await using temp = await createOpenShellTestWorkspace("multi-tenant-routing");
    const operatorDir = path.join(temp.dir, "operator");
    const workspaceA = path.join(temp.dir, "workspace-a");
    const workspaceB = path.join(temp.dir, "workspace-b");
    await fs.mkdir(operatorDir);
    await fs.mkdir(workspaceA);
    await fs.mkdir(workspaceB);
    await fs.writeFile(path.join(operatorDir, "policy-a.yaml"), "version: 1\n", { mode: 0o600 });
    await fs.writeFile(path.join(operatorDir, "policy-b.yaml"), "version: 1\n", { mode: 0o600 });
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(operatorDir, "openclaw.json"));

    const createdCalls: Array<{
      workspace?: string;
      gateway?: string;
      gatewayEndpoint?: string;
      args: string[];
    }> = [];
    const createdBySandbox = new Map<string, string>();
    cliMocks.runOpenShellCli.mockImplementation(async ({ context, args }) => {
      if (args[1] === "get") {
        const recorded = createdBySandbox.get(`${context.config.workspace}:${context.sandboxName}`);
        return recorded
          ? { code: 0, stdout: recorded, stderr: "" }
          : { code: 1, stdout: "", stderr: "sandbox not found" };
      }
      if (args.includes("--help")) {
        return { code: 0, stdout: "  --detach", stderr: "" };
      }
      if (args[1] === "create") {
        createdCalls.push({
          workspace: context.config.workspace,
          gateway: context.config.gateway,
          gatewayEndpoint: context.config.gatewayEndpoint,
          args,
        });
        const [key, value] = args[args.indexOf("--annotation") + 1].split("=");
        createdBySandbox.set(
          `${context.config.workspace}:${context.sandboxName}`,
          JSON.stringify({ phase: "Ready", annotations: { [key]: value } }),
        );
      }
      return { code: 0, stdout: "", stderr: "" };
    });
    sandboxMocks.runSshSandboxCommand.mockResolvedValue({
      stdout: Buffer.from("1\n"),
      stderr: Buffer.alloc(0),
      code: 0,
    });

    const pluginConfig = resolveOpenShellPluginConfig({
      requireIsolatedWorkspace: true,
      mode: "remote",
      gateway: "default-gw",
      from: "openclaw",
      agentOverrides: {
        "tenant-a": {
          workspace: "ws-tenant-a",
          from: "ghcr.io/example/ubuntu-dev:24.04",
          policy: "policy-a.yaml",
          providers: ["tenant-a-openai"],
        },
        "tenant-b": {
          gateway: "eu-gw",
          gatewayEndpoint: "https://eu-gw.example",
          workspace: "ws-tenant-b",
          from: "ghcr.io/example/python-ml:3.12",
          policy: "policy-b.yaml",
          providers: ["tenant-b-anthropic", "tenant-b-hf"],
        },
      },
    });
    const factory = createOpenShellSandboxBackendFactory({
      config: {},
      pluginConfig,
    });

    const backendA = await factory({
      sessionKey: "agent:tenant-a:main",
      scopeKey: "agent:tenant-a",
      agentId: "tenant-a",
      workspaceDir: workspaceA,
      agentWorkspaceDir: workspaceA,
      cfg: createOpenShellBackendSandboxConfig(),
    });
    const backendB = await factory({
      sessionKey: "agent:tenant-b:main",
      scopeKey: "agent:tenant-b",
      agentId: "tenant-b",
      workspaceDir: workspaceB,
      agentWorkspaceDir: workspaceB,
      cfg: createOpenShellBackendSandboxConfig(),
    });

    expect(backendA.configLabel).toBe("ghcr.io/example/ubuntu-dev:24.04");
    expect(backendA.backendMetadata).toEqual({
      workspace: "ws-tenant-a",
      gateway: "default-gw",
    });
    expect(backendB.configLabel).toBe("ghcr.io/example/python-ml:3.12");
    expect(backendB.backendMetadata).toEqual({
      workspace: "ws-tenant-b",
      gateway: "eu-gw",
      gatewayEndpoint: "https://eu-gw.example",
    });

    await backendA.runShellCommand({ script: "true" });
    await backendB.runShellCommand({ script: "true" });

    expect(createdCalls).toHaveLength(2);
    expect(createdCalls[0]).toMatchObject({
      workspace: "ws-tenant-a",
      gateway: "default-gw",
    });
    expect(createdCalls[0]?.args).toEqual(
      expect.arrayContaining([
        "create",
        "--from",
        "ghcr.io/example/ubuntu-dev:24.04",
        "--policy",
        "--no-auto-providers",
        "--provider",
        "tenant-a-openai",
      ]),
    );
    expect(createdCalls[1]).toMatchObject({
      workspace: "ws-tenant-b",
      gateway: "eu-gw",
      gatewayEndpoint: "https://eu-gw.example",
    });
    expect(createdCalls[1]?.args).toEqual(
      expect.arrayContaining([
        "create",
        "--from",
        "ghcr.io/example/python-ml:3.12",
        "--policy",
        "--no-auto-providers",
        "--provider",
        "tenant-b-anthropic",
        "--provider",
        "tenant-b-hf",
      ]),
    );
  });

  it("fails closed when requireIsolatedWorkspace is enabled without an isolated agent override", async () => {
    const factory = createOpenShellSandboxBackendFactory({
      config: {},
      pluginConfig: resolveOpenShellPluginConfig({
        requireIsolatedWorkspace: true,
        workspace: "shared-top-level",
        agentOverrides: {
          "tenant-a": { workspace: "ws-tenant-a" },
          "tenant-no-ws": { from: "ubuntu:24.04" },
        },
      }),
    });

    const baseParams = {
      sessionKey: "agent:unknown:main",
      scopeKey: "agent:unknown",
      workspaceDir: "/tmp/workspace",
      agentWorkspaceDir: "/tmp/workspace",
      cfg: createOpenShellBackendSandboxConfig(),
    };

    await expect(factory({ ...baseParams, agentId: "unknown" })).rejects.toThrow(
      /requireIsolatedWorkspace requires an explicit non-default workspace/,
    );
    await expect(factory({ ...baseParams, agentId: "tenant-no-ws" })).rejects.toThrow(
      /requireIsolatedWorkspace requires an explicit non-default workspace/,
    );
    await expect(factory(baseParams)).rejects.toThrow(
      /requireIsolatedWorkspace requires an explicit agentId/,
    );
    expect(cliMocks.runOpenShellCli).not.toHaveBeenCalled();
  });

  it("targets persisted backendMetadata in describeRuntime and removeRuntime after config overrides change", async () => {
    cliMocks.runOpenShellCli.mockResolvedValue({
      code: 0,
      stdout: trustedOpenShellRuntimeOutput(),
      stderr: "",
    });

    const manager = createOpenShellSandboxBackendManager({
      pluginConfig: resolveOpenShellPluginConfig({
        requireIsolatedWorkspace: true,
        agentOverrides: {
          "tenant-a": {
            workspace: "ws-old-a",
            gateway: "gw-old",
            gatewayEndpoint: "https://old.example",
            from: "ubuntu:22.04",
          },
        },
      }),
    });

    const persistedEntry = {
      ...createOpenShellRuntimeEntryFixture("oc-0123456789abcdef", "ubuntu:22.04"),
      sessionKey: "agent:tenant-a",
      backendMetadata: {
        workspace: "ws-old-a",
        gateway: "gw-old",
        gatewayEndpoint: "https://old.example",
      },
    };

    const updatedConfig: OpenClawConfig = {
      plugins: {
        entries: {
          openshell: {
            enabled: true,
            config: {
              requireIsolatedWorkspace: true,
              agentOverrides: {
                "tenant-a": {
                  workspace: "ws-new-a",
                  gateway: "gw-new",
                  gatewayEndpoint: "https://new.example",
                  from: "ubuntu:24.04",
                },
              },
            },
          },
        },
      },
    };

    const described = await manager.describeRuntime({
      entry: persistedEntry,
      config: updatedConfig,
      agentId: "tenant-a",
    });
    expect(described).toEqual({
      running: true,
      actualConfigLabel: "ubuntu:22.04",
      configLabelMatch: false,
    });
    expect(cliMocks.runOpenShellCli).toHaveBeenLastCalledWith({
      context: {
        sandboxName: "oc-0123456789abcdef",
        config: expect.objectContaining({
          workspace: "ws-old-a",
          gateway: "gw-old",
          gatewayEndpoint: "https://old.example",
        }),
      },
      args: ["sandbox", "get", "oc-0123456789abcdef", "--output", "json"],
    });

    const removedOverrideConfig: OpenClawConfig = {
      plugins: {
        entries: {
          openshell: {
            enabled: true,
            config: {
              requireIsolatedWorkspace: true,
              agentOverrides: {},
            },
          },
        },
      },
    };

    await manager.removeRuntime({
      entry: persistedEntry,
      config: removedOverrideConfig,
      agentId: "tenant-a",
    });
    expect(cliMocks.runOpenShellCli).toHaveBeenLastCalledWith({
      context: {
        sandboxName: "oc-0123456789abcdef",
        config: expect.objectContaining({
          workspace: "ws-old-a",
          gateway: "gw-old",
          gatewayEndpoint: "https://old.example",
        }),
      },
      args: ["sandbox", "delete", "oc-0123456789abcdef"],
    });

    const entryWithoutMetadata = createOpenShellRuntimeEntryFixture("oc-fedcba9876543210");
    cliMocks.runOpenShellCli.mockClear();
    await expect(
      manager.describeRuntime({
        entry: entryWithoutMetadata,
        config: updatedConfig,
        agentId: "tenant-a",
      }),
    ).rejects.toThrow(/missing persisted workspace placement metadata/);
    await expect(
      manager.removeRuntime({
        entry: entryWithoutMetadata,
        config: updatedConfig,
        agentId: "tenant-a",
      }),
    ).rejects.toThrow(/missing persisted workspace placement metadata/);
    expect(cliMocks.runOpenShellCli).not.toHaveBeenCalled();
  });

  it("isolates detached-create capability probes per workspace without thrashing", async () => {
    await using temp = await createOpenShellTestWorkspace("detached-cache");
    const operatorDir = path.join(temp.dir, "operator");
    const workspaceDir = path.join(temp.dir, "workspace");
    await fs.mkdir(operatorDir);
    await fs.mkdir(workspaceDir);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(operatorDir, "openclaw.json"));

    const helpCounts = new Map<string, number>();
    const createFlags = new Map<string, string[]>();
    cliMocks.runOpenShellCli.mockImplementation(async ({ context, args }) => {
      const ws = context.config.workspace ?? "";
      if (args[1] === "get") {
        return { code: 1, stdout: "", stderr: "sandbox not found" };
      }
      if (args.includes("--help")) {
        helpCounts.set(ws, (helpCounts.get(ws) ?? 0) + 1);
        if (ws === "ws-cache-fail" && helpCounts.get(ws) === 1) {
          return { code: 1, stdout: "", stderr: "transient help error" };
        }
        return {
          code: 0,
          stdout: ws === "ws-cache-b" ? "  --name" : "  --detach",
          stderr: "",
        };
      }
      if (args[1] === "create") {
        createFlags.set(`${ws}:${context.sandboxName}`, args);
      }
      return { code: 0, stdout: "", stderr: "" };
    });
    sandboxMocks.runSshSandboxCommand.mockResolvedValue({
      stdout: Buffer.from("1\n"),
      stderr: Buffer.alloc(0),
      code: 0,
    });

    const factory = createOpenShellSandboxBackendFactory({
      config: {},
      pluginConfig: resolveOpenShellPluginConfig({
        mode: "remote",
        agentOverrides: {
          "cache-a": { workspace: "ws-cache-a" },
          "cache-b": { workspace: "ws-cache-b" },
          "cache-fail": { workspace: "ws-cache-fail" },
        },
      }),
    });

    const runCreate = async (agentId: string, scopeKey: string) => {
      const backend = await factory({
        sessionKey: `${scopeKey}:turn`,
        scopeKey,
        agentId,
        workspaceDir,
        agentWorkspaceDir: workspaceDir,
        cfg: createOpenShellBackendSandboxConfig(),
      });
      await backend.runShellCommand({ script: "true" });
      return backend.runtimeId;
    };

    const [a1, b1] = await Promise.all([
      runCreate("cache-a", "agent:cache-a:1"),
      runCreate("cache-b", "agent:cache-b:1"),
    ]);
    await expect(runCreate("cache-fail", "agent:cache-fail:1")).rejects.toThrow(
      "transient help error",
    );
    const [a2, b2, f2] = await Promise.all([
      runCreate("cache-a", "agent:cache-a:2"),
      runCreate("cache-b", "agent:cache-b:2"),
      runCreate("cache-fail", "agent:cache-fail:2"),
    ]);

    expect(helpCounts.get("ws-cache-a")).toBe(1);
    expect(helpCounts.get("ws-cache-b")).toBe(1);
    expect(helpCounts.get("ws-cache-fail")).toBe(2);
    expect(createFlags.get(`ws-cache-a:${a1}`)).toContain("--detach");
    expect(createFlags.get(`ws-cache-a:${a2}`)).toContain("--detach");
    expect(createFlags.get(`ws-cache-b:${b1}`)).not.toContain("--detach");
    expect(createFlags.get(`ws-cache-b:${b2}`)).not.toContain("--detach");
    expect(createFlags.get(`ws-cache-fail:${f2}`)).toContain("--detach");
  });

  it.each(["policy", "rootfs"] as const)(
    "enforces operator-owned creation-source admission for overridden %s paths",
    async (kind) => {
      await using temp = await createOpenShellTestWorkspace("override-admission");
      const operatorDir = path.join(temp.dir, "operator");
      const workspaceDir = path.join(temp.dir, "workspace");
      await fs.mkdir(operatorDir);
      await fs.mkdir(workspaceDir);
      const unsafePath = path.join(workspaceDir, kind === "rootfs" ? "rootfs.tar" : "policy.yaml");
      await fs.writeFile(unsafePath, "untrusted", { mode: 0o600 });
      vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(operatorDir, "openclaw.json"));
      cliMocks.runOpenShellCli.mockImplementation(async ({ args }) =>
        args.includes("--help")
          ? { code: 0, stdout: "  --detach", stderr: "" }
          : { code: 1, stdout: "", stderr: "sandbox not found" },
      );

      const factory = createOpenShellSandboxBackendFactory({
        config: {},
        pluginConfig: resolveOpenShellPluginConfig({
          mode: "remote",
          requireIsolatedWorkspace: true,
          agentOverrides: {
            "tenant-a": {
              workspace: "ws-tenant-a",
              ...(kind === "rootfs" ? { from: unsafePath } : { policy: unsafePath }),
            },
          },
        }),
      });

      const backend = await factory({
        sessionKey: "agent:tenant-a:main",
        scopeKey: "agent:tenant-a",
        agentId: "tenant-a",
        workspaceDir,
        agentWorkspaceDir: workspaceDir,
        cfg: createOpenShellBackendSandboxConfig(),
      });

      await expect(backend.runShellCommand({ script: "true" })).rejects.toThrow(/operator-owned/);
      expect(
        cliMocks.runOpenShellCli.mock.calls.some(
          ([call]) => call.args[1] === "create" && !call.args.includes("--help"),
        ),
      ).toBe(false);
    },
  );
});
