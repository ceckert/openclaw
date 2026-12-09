import { expectDefined } from "@openclaw/normalization-core";
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";
import { describe, expect, it, vi } from "vitest";
import { setMattermostRuntime } from "../runtime.js";
import { resolveMattermostAccount } from "./accounts.js";
import { resolveMattermostMonitorInboundAccess } from "./monitor-auth.js";
import { buildMattermostEventPlan } from "./monitor-event-plan.js";
import type { MattermostMonitorContext } from "./monitor-types.js";
import type { OpenClawConfig } from "./runtime-api.js";

function monitor(accountId = "alice") {
  const cfg: OpenClawConfig = {
    agents: { entries: { alice: {}, bob: {} } },
    bindings: ["alice", "bob"].map((id) => ({
      agentId: id,
      match: { channel: "mattermost", accountId: id },
    })),
    channels: {
      mattermost: {
        replyToMode: "all",
        threadSessionScope: "channel",
        accounts: { alice: {}, bob: {} },
      },
    },
  };
  const core = createPluginRuntimeMock();
  core.channel.routing.resolveAgentRoute = resolveAgentRoute;
  core.channel.inbound.buildContext = buildChannelInboundEventContext;
  return {
    cfg,
    core,
    account: resolveMattermostAccount({ cfg, accountId }),
    resources: { resolveChannelInfo: vi.fn() },
    logVerboseMessage: vi.fn(),
  } as unknown as MattermostMonitorContext;
}

describe("Mattermost channel session memory", () => {
  it.each(
    ["O", "P", "G"].flatMap((type) => [
      { type, existingThread: false },
      { type, existingThread: true },
    ]),
  )(
    "shares one $type channel session across roots (existing thread: $existingThread)",
    async ({ type, existingThread }) => {
      const context = monitor();
      setMattermostRuntime(context.core);
      const kind = type === "O" ? "channel" : "group";
      for (const root of ["first-root", "second-root"]) {
        const messageId = existingThread ? `reply-${root}` : root;
        const plan = expectDefined(
          await buildMattermostEventPlan(context, {
            channelId: "room",
            senderId: "member",
            postId: messageId,
            threadRootId: existingThread ? root : undefined,
            channelInfo: { id: "room", type },
            dropLabel: "post",
          }),
          "Mattermost event plan",
        );
        const turn = plan.turn(messageId);
        const channelIngress = await resolveMattermostMonitorInboundAccess({
          account: context.account,
          cfg: context.cfg,
          senderId: "member",
          senderName: "Member",
          channelId: "room",
          threadId: turn.threadId,
          kind,
          groupPolicy: "open",
          storeAllowFrom: [],
          allowTextCommands: false,
          hasControlCommand: false,
          contextBinding: {
            agentId: turn.agentId,
            sessionKey: turn.sessionKey,
            messageId,
            nativeChannelId: "room",
            inboundEventKind: "user_request",
          },
        });
        expect(channelIngress.ingress.decision).toBe("allow");
        expect(
          plan.buildContext({
            channelIngress,
            messageId,
            sender: { name: "Member" },
            message: { rawBody: "hello" },
            commandAuthorized: channelIngress.commandAccess.authorized,
          }),
        ).toMatchObject({
          SessionKey: `agent:alice:mattermost:${kind}:room`,
          ReplyToId: root,
          MessageThreadId: root,
          NativeChannelId: "room",
        });
        expect(plan.thread.parentSessionKey).toBeUndefined();
      }
    },
  );

  it("keeps different channel and account-bound agent memories isolated", async () => {
    const plans = await Promise.all(
      [
        { accountId: "alice", channelId: "first" },
        { accountId: "alice", channelId: "second" },
        { accountId: "bob", channelId: "first" },
      ].map(({ accountId, channelId }) =>
        buildMattermostEventPlan(monitor(accountId), {
          channelId,
          senderId: "member",
          postId: "post",
          threadRootId: "root",
          channelInfo: { id: channelId, type: "P" },
          dropLabel: "post",
        }),
      ),
    );
    expect(plans.map((plan) => plan?.thread.sessionKey)).toEqual([
      "agent:alice:mattermost:group:first",
      "agent:alice:mattermost:group:second",
      "agent:bob:mattermost:group:first",
    ]);
  });
});

describe("Mattermost channel display name", () => {
  it.each([
    { infoDisplayName: "Town Square", expected: "Town Square" },
    { infoDisplayName: "", expected: "town-square" },
  ])(
    "skips an empty event display name (channel info: '$infoDisplayName')",
    async ({ infoDisplayName, expected }) => {
      const plan = await buildMattermostEventPlan(monitor(), {
        channelId: "room",
        senderId: "member",
        channelInfo: { id: "room", type: "O", name: "town-square", display_name: infoDisplayName },
        channelDisplay: "",
        dropLabel: "post",
      });
      expect(plan?.channelDisplay).toBe(expected);
    },
  );
});
