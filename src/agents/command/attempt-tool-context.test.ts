import { describe, expect, it } from "vitest";
import {
  getCommandSenderAuthority,
  withCommandSenderAuthority,
} from "../../auto-reply/command-sender-authority.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveSenderToolPolicy } from "../sender-tool-policy.js";
import { buildCommandAttemptToolContext } from "./attempt-tool-context.js";

it.each(["id", "name", "username", "e164", "allowed"] as const)(
  "applies %s sender policy to command attempts",
  (selector) => {
    const key = {
      id: "id:guest",
      name: "name:Guest Name",
      username: "username:guest-user",
      e164: "e164:+15555550123",
      allowed: "id:another",
    }[selector];
    const cfg: OpenClawConfig = { tools: { toolsBySender: { [key]: { deny: ["exec"] } } } };
    const context = buildCommandAttemptToolContext({
      cfg,
      opts: { message: "check sender policy" },
      messageChannel: "discord",
      runContext: {
        senderId: "guest",
        senderName: "Guest Name",
        senderUsername: "guest-user",
        senderE164: "+15555550123",
      },
      sessionEntry: undefined,
      spawnedBy: undefined,
    });
    const policy = resolveSenderToolPolicy({
      config: cfg,
      sessionKey: "agent:main:discord:direct:guest",
      ...context,
    });
    expect(policy?.deny?.includes("exec") ?? false).toBe(selector !== "allowed");
  },
);

const baseParams = {
  cfg: {},
  messageChannel: "webchat",
  opts: { message: "hello" },
  sessionEntry: undefined,
  spawnedBy: undefined,
};

describe("buildCommandAttemptToolContext", () => {
  it("carries the authenticated command sender from the admitted run context", () => {
    const identity = Object.freeze({ profileId: "profile-a", userId: "user-a" });
    const context = buildCommandAttemptToolContext({
      ...baseParams,
      runContext: withCommandSenderAuthority({ senderId: "client-a" }, () => identity),
    });
    expect(getCommandSenderAuthority(context)?.()).toBe(identity);
    expect(context.senderId).toBe("client-a");
  });

  it("leaves the command sender absent when the run context has none", () => {
    const context = buildCommandAttemptToolContext({
      ...baseParams,
      runContext: { senderId: "client-a" },
    });
    expect(getCommandSenderAuthority(context)).toBeUndefined();
  });
});
