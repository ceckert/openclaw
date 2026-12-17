import fsSync from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildOpenShellBackendMetadata,
  createOpenShellPluginConfigSchema,
  resolveOpenShellPlacementMetadata,
  resolveOpenShellPluginConfig,
  resolveOpenShellPluginConfigForAgent,
} from "./config.js";
import { createWorkerFixture } from "./worker.test-support.js";

const parse = (config: unknown) => createOpenShellPluginConfigSchema().safeParse?.(config).success;
const resolveWorkspace = (remoteRoot: string) =>
  resolveOpenShellPluginConfig({
    worker: createWorkerFixture({ agentId: "main", remoteRoot }),
  });

describe("openshell plugin config", () => {
  it("applies defaults", () => {
    expect(resolveOpenShellPluginConfig(undefined)).toEqual({
      mode: "mirror",
      command: "openshell",
      gateway: undefined,
      gatewayEndpoint: undefined,
      workspace: undefined,
      from: "openclaw",
      policy: undefined,
      providers: [],
      gpu: false,
      autoProviders: true,
      remoteWorkspaceDir: "/sandbox",
      remoteAgentWorkspaceDir: "/agent",
      timeoutMs: 120_000,
    });
  });

  it.each([
    ["sandbox", "must be absolute"],
    ["/tmp/victim", "must stay under /sandbox or /agent"],
  ])("rejects unmanaged remote path %s", (remoteWorkspaceDir, message) => {
    const config = { remoteWorkspaceDir };
    expect(parse(config)).toBe(false);
    expect(() => resolveOpenShellPluginConfig(config)).toThrow(
      `OpenShell remoteWorkspaceDir ${message}`,
    );
  });

  it("rejects normalized paths that escape managed sandbox roots during config validation", () => {
    expect(parse({ remoteAgentWorkspaceDir: "/agent/../../etc" })).toBe(false);
  });

  it("preserves shipped equal workspace roots", () => {
    const config = {
      remoteWorkspaceDir: "/sandbox/project",
      remoteAgentWorkspaceDir: "/sandbox/project",
    };
    expect(parse(config)).toBe(true);
    expect(resolveOpenShellPluginConfig(config)).toMatchObject(config);
  });

  it("requires a literal, normalized private agent workspace root", () => {
    expect(resolveWorkspace("/agent/canonical").worker?.agentWorkspace?.remoteRoot).toBe(
      "/agent/canonical",
    );
    const rejectedRoots =
      "/agent /sandbox /etc/private /agent/a/../b /agent/* /agent/[ab] /agent/{a,b} /agent/!(private) /agent/a\\b";
    for (const root of rejectedRoots.split(" ")) {
      expect(() => resolveWorkspace(root)).toThrow();
    }
  });

  it("rejects timeouts beyond Node's safe timer range", () => {
    expect(() => resolveOpenShellPluginConfig({ timeoutSeconds: 2_147_001 })).toThrow(
      "timeoutSeconds must be a number <= 2147000",
    );
  });

  it("keeps the runtime json schema in sync with the manifest config schema", () => {
    const manifest = JSON.parse(
      fsSync.readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"),
    ) as { configSchema?: unknown };

    expect(createOpenShellPluginConfigSchema().jsonSchema).toEqual(manifest.configSchema);
  });

  it("validates per-agent overrides and enforces requireIsolatedWorkspace invariants", () => {
    const resolved = resolveOpenShellPluginConfig({
      requireIsolatedWorkspace: true,
      from: "openclaw",
      gateway: "shared-gw",
      agentOverrides: {
        "tenant-a": {
          workspace: "ws-tenant-a",
          from: "ubuntu-dev:24.04",
          policy: "/etc/openclaw/tenant-a.yaml",
          providers: ["anthropic", "anthropic", "openai"],
          mode: "remote",
        },
        "tenant-b": {
          gateway: "gw-b",
          gatewayEndpoint: "https://gw-b.example",
          workspace: "ws-tenant-b",
          from: "debian-ml:12",
          providers: ["nvidia"],
        },
      },
    });

    expect(resolved.requireIsolatedWorkspace).toBe(true);
    expect(resolved.autoProviders).toBe(false);
    expect(resolved.agentOverrides?.["tenant-a"]?.providers).toEqual(["anthropic", "openai"]);

    const agentA = resolveOpenShellPluginConfigForAgent(resolved, "tenant-a");
    expect(agentA).toMatchObject({
      gateway: "shared-gw",
      workspace: "ws-tenant-a",
      from: "ubuntu-dev:24.04",
      policy: "/etc/openclaw/tenant-a.yaml",
      providers: ["anthropic", "openai"],
      autoProviders: false,
      mode: "remote",
    });
    expect(buildOpenShellBackendMetadata(agentA)).toEqual({
      workspace: "ws-tenant-a",
      gateway: "shared-gw",
    });

    const agentB = resolveOpenShellPluginConfigForAgent(resolved, "tenant-b");
    expect(agentB).toMatchObject({
      gateway: "gw-b",
      gatewayEndpoint: "https://gw-b.example",
      workspace: "ws-tenant-b",
      from: "debian-ml:12",
      providers: ["nvidia"],
      autoProviders: false,
      mode: "mirror",
    });
    expect(buildOpenShellBackendMetadata(agentB)).toEqual({
      workspace: "ws-tenant-b",
      gateway: "gw-b",
      gatewayEndpoint: "https://gw-b.example",
    });

    expect(() => resolveOpenShellPluginConfigForAgent(resolved, "tenant-missing")).toThrow(
      /requireIsolatedWorkspace requires an explicit non-default workspace/,
    );
    expect(() => resolveOpenShellPluginConfigForAgent(resolved, undefined)).toThrow(
      /requireIsolatedWorkspace requires an explicit agentId/,
    );

    expect(() =>
      resolveOpenShellPluginConfig({ requireIsolatedWorkspace: true, autoProviders: true }),
    ).toThrow(/autoProviders cannot be true when requireIsolatedWorkspace is enabled/);
    expect(() =>
      resolveOpenShellPluginConfig({
        requireIsolatedWorkspace: true,
        agentOverrides: {
          "tenant-a": { workspace: "ws-tenant-a", autoProviders: true },
        },
      }),
    ).toThrow(/autoProviders cannot be true when requireIsolatedWorkspace is enabled/);
    expect(() =>
      resolveOpenShellPluginConfig({
        requireIsolatedWorkspace: true,
        agentOverrides: {
          "tenant-a": { workspace: "default" },
        },
      }),
    ).toThrow(/workspace cannot be "default" when requireIsolatedWorkspace is enabled/);
    expect(
      parse({
        agentOverrides: {
          "tenant-a": { workspace: "Invalid_Workspace" },
        },
      }),
    ).toBe(false);
    expect(
      parse({
        agentOverrides: {
          "Bad Agent": { workspace: "ws-a" },
        },
      }),
    ).toBe(false);

    expect(
      resolveOpenShellPlacementMetadata(
        { workspace: "ws-tenant-a", gateway: "gw-a" },
        { requireIsolatedWorkspace: true, runtimeId: "oc-123" },
      ),
    ).toEqual({ workspace: "ws-tenant-a", gateway: "gw-a" });
    expect(() =>
      resolveOpenShellPlacementMetadata(undefined, {
        requireIsolatedWorkspace: true,
        runtimeId: "oc-123",
      }),
    ).toThrow(/missing persisted workspace placement metadata/);
    expect(() =>
      resolveOpenShellPlacementMetadata(
        { workspace: "default" },
        { requireIsolatedWorkspace: true, runtimeId: "oc-123" },
      ),
    ).toThrow(/requires a non-default persisted workspace/);
  });
});
