import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type {
  MattermostChannel,
  MattermostClient,
  MattermostPost,
  MattermostReaction,
} from "./client.js";
import { createMattermostSleepController } from "./monitor-sleep.js";
import {
  createMattermostConnectOnce,
  parseMattermostEventPayload,
  parseMattermostPost,
  type MattermostEventPayload,
} from "./monitor-websocket.js";
import { runWithReconnect } from "./reconnect.js";
import type { RuntimeEnv } from "./runtime-api.js";

const { createWebSocket, delaySpy } = vi.hoisted(() => ({
  createWebSocket: vi.fn(),
  delaySpy: vi.fn(async () => {}),
}));

vi.mock("node:timers/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:timers/promises")>()),
  setTimeout: delaySpy,
}));

vi.mock("openclaw/plugin-sdk/websocket-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/websocket-runtime")>();
  return {
    ...actual,
    WebSocket: Object.assign(
      vi.fn(function (...args: ConstructorParameters<typeof actual.WebSocket>) {
        return createWebSocket(...args) ?? new actual.WebSocket(...args);
      }),
      actual.WebSocket,
    ),
  };
});

class FakeWebSocket extends EventEmitter {
  readyState = 1;
  closeCalls: Array<{ code?: number; reason?: string }> = [];
  terminateCalls = 0;
  ping(): void {}
  send(data: string): void {
    const parsed = JSON.parse(data) as { seq?: number; action?: string };
    if (parsed.action === "authentication_challenge" && typeof parsed.seq === "number") {
      queueMicrotask(() => {
        this.emit("message", Buffer.from(JSON.stringify({ status: "OK", seq_reply: parsed.seq })));
      });
    }
  }
  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    this.readyState = 3;
    queueMicrotask(() => {
      this.emit("close", code ?? 1000, Buffer.from(reason ?? "", "utf8"));
    });
  }
  terminate(): void {
    this.terminateCalls += 1;
    this.readyState = 3;
    queueMicrotask(() => {
      this.emit("close", 1006, Buffer.from("", "utf8"));
    });
  }
}

const createRuntime = (): RuntimeEnv => ({
  log: vi.fn(),
  error: vi.fn(),
  exit: (code: number): never => {
    throw new Error(`exit ${code}`);
  },
});

function createMockClient(routes: {
  userChannels?: MattermostChannel[];
  channelPosts?: Record<string, { order: string[]; posts: Record<string, MattermostPost> }>;
  postReactions?: Record<string, MattermostReaction[]>;
}): MattermostClient {
  const request = vi.fn(async <T>(path: string): Promise<T> => {
    if (path.startsWith("/users/bot-1/channels")) {
      return (routes.userChannels ?? []) as T;
    }
    const postsMatch = /^\/channels\/([^/]+)\/posts(?:\?(.*))?$/.exec(path);
    if (postsMatch) {
      const channelId = decodeURIComponent(postsMatch[1]!);
      const result = routes.channelPosts?.[channelId];
      const since = new URLSearchParams(postsMatch[2]).get("since");
      if (!result || !since) {
        return (result ?? { order: [], posts: {} }) as T;
      }
      return {
        ...result,
        order: result.order.filter((id) => {
          const post = result.posts[id]!;
          return (post.update_at ?? (post.edit_at || post.create_at || 0)) > Number(since);
        }),
      } as T;
    }
    const reactionsMatch = /^\/posts\/([^/]+)\/reactions$/.exec(path);
    if (reactionsMatch) {
      const postId = decodeURIComponent(reactionsMatch[1]!);
      return (routes.postReactions?.[postId] ?? []) as T;
    }
    throw new Error(`Unexpected Mattermost API request: ${path}`);
  });
  return {
    baseUrl: "https://mm.example.test",
    apiBaseUrl: "https://mm.example.test/api/v4",
    token: "bot-token",
    request: request as MattermostClient["request"],
    fetchImpl: vi.fn() as unknown as MattermostClient["fetchImpl"],
  };
}

describe("Mattermost monitor sleep/wake lifecycle", () => {
  function recovery(client: MattermostClient, onPosted: (raw: string) => Promise<void> = vi.fn()) {
    const abort = new AbortController();
    const controller = createMattermostSleepController({
      accountId: "default",
      client,
      botUserId: "bot-1",
      outerAbortSignal: abort.signal,
      onPosted,
      onEdited: vi.fn(),
      onReaction: vi.fn(),
      runtime: createRuntime(),
      nowMs: () => 1000,
      reconnectTimeoutMs: 100,
    });
    return { controller, abort };
  }

  it.each(["abort", "timeout"])(
    "refuses to replay without socket authentication on %s",
    async (failure) => {
      vi.useFakeTimers();
      try {
        const client = createMockClient({ userChannels: [{ id: "dm" }] });
        const { controller, abort } = recovery(client);
        const result = controller.resume({ sinceMs: 1000 });
        if (failure === "abort") {
          abort.abort();
        } else {
          vi.advanceTimersByTime(100);
        }
        await expect(result).rejects.toThrow();
        expect(client.request).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("keeps posts arriving during disconnect eligible for recovery", async () => {
    const onPosted = vi.fn(async (_raw: string) => {});
    const { controller } = recovery(
      createMockClient({
        userChannels: [{ id: "dm" }],
        channelPosts: {
          dm: {
            order: ["race"],
            posts: { race: { id: "race", create_at: 1000, user_id: "user-1" } },
          },
        },
      }),
      onPosted,
    );
    const snapshot = await controller.suspend();
    const result = controller.resume({
      sinceMs: snapshot.suspendedAtMs,
      lastSeenPostByChannel: snapshot.lastSeenPostByChannel,
    });
    controller.onAuthenticated();
    await result;
    expect(onPosted).toHaveBeenCalledTimes(1);
  });

  it.each(["read", "admit", "reaction lookup"])(
    "retries a failed %s without losing or redelivering a post",
    async (failure) => {
      const accepted: string[] = [];
      let unavailable = true;
      const client = createMockClient({
        userChannels: [{ id: "first" }, { id: "second" }],
        get postReactions() {
          if (unavailable) {
            throw new Error("reactions unavailable");
          }
          return {};
        },
        channelPosts: {
          first: {
            order: ["one"],
            posts: { one: { id: "one", user_id: "sender", create_at: 1001 } },
          },
          get second() {
            if (failure === "read" && unavailable) {
              throw new Error("backfill unavailable");
            }
            return {
              order: ["two"],
              posts: {
                two: {
                  id: "two",
                  user_id: "sender",
                  create_at: 1002,
                  has_reactions: failure === "reaction lookup",
                },
              },
            };
          },
        },
      });
      const { controller } = recovery(client, async (raw) => {
        const post = parseMattermostPost(parseMattermostEventPayload(raw)?.data?.post);
        if (failure === "admit" && post?.id === "two" && unavailable) {
          throw new Error("admission unavailable");
        }
        accepted.push(post?.id ?? "missing");
      });
      controller.onAuthenticated();
      await expect(controller.resume({ sinceMs: 1000 })).rejects.toThrow(/unavailable/);
      unavailable = false;
      await expect(controller.resume({ sinceMs: 1000 })).resolves.toMatchObject({
        resumed: true,
        channelsChecked: 2,
        replayedEvents: 1,
      });
      expect(accepted).toEqual(["one", "two"]);
    },
  );

  it("reads more than one normal page and rejects an ambiguous full since window", async () => {
    const posts = Array.from({ length: 1000 }, (_, i) => ({
      id: String(i),
      create_at: 1000 + i,
      user_id: "u",
    }));
    const order = posts.slice(0, 201).map((p) => p.id);
    const { controller } = recovery(
      createMockClient({
        userChannels: [{ id: "dm" }],
        channelPosts: { dm: { order, posts: Object.fromEntries(posts.map((p) => [p.id, p])) } },
      }),
    );
    controller.onAuthenticated();
    await expect(controller.resume({ sinceMs: 1000 })).resolves.toMatchObject({
      replayedEvents: 201,
    });
    order.push(...posts.slice(201).map((p) => p.id));
    await expect(controller.resume({ sinceMs: 1000 })).rejects.toThrow(/1000/);
  });

  it("suspends WS without aborting monitor, reconnects with 0ms backoff, and replays missed posts/edits/reactions across new channels", async () => {
    delaySpy.mockClear();
    const sockets: FakeWebSocket[] = [];
    createWebSocket.mockImplementation(() => {
      const ws = new FakeWebSocket();
      sockets.push(ws);
      queueMicrotask(() => ws.emit("open"));
      return ws;
    });

    const sleptAtMs = 1_700_000_100_000;
    const outerAbort = new AbortController();
    const receivedPosted: string[] = [];
    const receivedEdited: MattermostPost[] = [];
    const receivedReactions: MattermostEventPayload[] = [];
    const reconnectDelays: number[] = [];

    let asleep = false;
    const client = createMockClient({
      get userChannels() {
        return asleep
          ? [
              {
                id: "ch-existing",
                name: "town-square",
                display_name: "Town Square",
                type: "O",
                team_id: "team-1",
              },
              {
                id: "ch-new-dm",
                name: "dm-new",
                display_name: "New DM",
                type: "D",
                team_id: "",
              },
            ]
          : [
              {
                id: "ch-existing",
                name: "town-square",
                display_name: "Town Square",
                type: "O",
                team_id: "team-1",
              },
            ];
      },
      channelPosts: {
        "ch-existing": {
          order: [
            "post-new-1",
            "post-before-edited",
            "post-seen-before",
            "post-deleted",
            "post-bot",
          ],
          posts: {
            "post-seen-before": {
              id: "post-seen-before",
              channel_id: "ch-existing",
              user_id: "user-1",
              message: "before sleep",
              create_at: sleptAtMs - 10_000,
              edit_at: 0,
            },
            "post-before-edited": {
              id: "post-before-edited",
              channel_id: "ch-existing",
              user_id: "user-1",
              message: "edited while asleep",
              create_at: sleptAtMs - 5_000,
              edit_at: sleptAtMs + 2_000,
              has_reactions: true,
            },
            "post-new-1": {
              id: "post-new-1",
              channel_id: "ch-existing",
              user_id: "user-2",
              message: "hello while asleep",
              create_at: sleptAtMs + 5_000,
              metadata: {
                reactions: [
                  {
                    user_id: "user-3",
                    post_id: "post-new-1",
                    emoji_name: "thumbsup",
                    create_at: sleptAtMs + 6_000,
                  },
                  {
                    user_id: "bot-1",
                    post_id: "post-new-1",
                    emoji_name: "robot",
                    create_at: sleptAtMs + 6_500,
                  },
                  {
                    user_id: "user-3",
                    post_id: "post-new-1",
                    emoji_name: "old",
                    create_at: sleptAtMs - 1_000,
                  },
                ],
              },
            },
            "post-deleted": {
              id: "post-deleted",
              channel_id: "ch-existing",
              user_id: "user-2",
              message: "deleted",
              create_at: sleptAtMs + 7_000,
              delete_at: sleptAtMs + 8_000,
            },
            "post-bot": {
              id: "post-bot",
              channel_id: "ch-existing",
              user_id: "bot-1",
              message: "bot message",
              create_at: sleptAtMs + 9_000,
            },
          },
        },
        "ch-new-dm": {
          order: ["post-dm-1"],
          posts: {
            "post-dm-1": {
              id: "post-dm-1",
              channel_id: "ch-new-dm",
              user_id: "user-9",
              message: "new dm during sleep",
              create_at: sleptAtMs + 10_000,
            },
          },
        },
      },
      postReactions: {
        "post-before-edited": [
          {
            user_id: "user-4",
            post_id: "post-before-edited",
            emoji_name: "eyes",
            create_at: sleptAtMs + 3_000,
          },
        ],
      },
    });

    const controller = createMattermostSleepController({
      accountId: "default",
      client,
      botUserId: "bot-1",
      outerAbortSignal: outerAbort.signal,
      onPosted: async (raw) => {
        receivedPosted.push(raw);
      },
      onEdited: (post) => {
        receivedEdited.push(post);
      },
      onReaction: async (payload) => {
        receivedReactions.push(payload);
      },
      runtime: createRuntime(),
      nowMs: () => sleptAtMs,
    });

    let seq = 1;
    let currentAttemptAbort: AbortSignal | undefined;
    const connectOnceRaw = createMattermostConnectOnce({
      wsUrl: "wss://mm.example.test/api/v4/websocket",
      botToken: "bot-token",
      abortSignal: outerAbort.signal,
      getAttemptAbortSignal: () => currentAttemptAbort,
      isSuspended: controller.isSuspended,
      onAuthenticated: controller.onAuthenticated,
      runtime: createRuntime(),
      nextSeq: () => seq++,
      onPosted: async (raw) => {
        receivedPosted.push(raw);
        controller.recordIncomingRawEvent(raw);
      },
      onEdited: (post) => {
        receivedEdited.push(post);
        controller.recordEditedPost(post);
      },
      onReaction: async (payload) => {
        receivedReactions.push(payload);
      },
      getBotUpdateAt: async () => 1,
    });
    const connectOnce = async () => {
      currentAttemptAbort = controller.beginConnectAttempt();
      try {
        await connectOnceRaw();
      } finally {
        currentAttemptAbort = undefined;
        controller.endConnectAttempt();
      }
    };

    const monitorPromise = runWithReconnect(connectOnce, {
      abortSignal: outerAbort.signal,
      waitWhilePaused: controller.waitWhilePaused,
      consumeImmediateReconnect: controller.consumeImmediateReconnect,
      onReconnect: (delayMs) => reconnectDelays.push(delayMs),
    });

    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    await vi.waitFor(() => expect(sockets[0]!.readyState).toBe(1));

    // Simulate a live post received before sleep so lastSeenPostByChannel tracks it.
    sockets[0]!.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          event: "posted",
          data: {
            post: JSON.stringify({
              id: "post-seen-before",
              channel_id: "ch-existing",
              user_id: "user-1",
              message: "before sleep",
            }),
            channel_id: "ch-existing",
          },
          broadcast: { channel_id: "ch-existing" },
        }),
      ),
    );
    await vi.waitFor(() => expect(receivedPosted).toHaveLength(1));
    receivedPosted.length = 0;

    // 1. Suspend
    const suspended = await controller.suspend();
    expect(suspended.suspended).toBe(true);
    expect(suspended.suspendedAtMs).toBe(sleptAtMs);
    expect(suspended.lastSeenPostByChannel["ch-existing"]).toBe("post-seen-before");
    expect(outerAbort.signal.aborted).toBe(false);
    expect(sockets[0]!.closeCalls).toEqual([{ code: 1000, reason: "suspended" }]);
    // While suspended, no second WS should be opened.
    expect(sockets).toHaveLength(1);

    // Simulate a brand-new DM channel and posts arriving while asleep
    asleep = true;

    // 2. Resume with immediateReconnect: true (0ms backoff)
    const resumed = await controller.resume({
      sinceMs: sleptAtMs,
      lastSeenPostByChannel: suspended.lastSeenPostByChannel,
      immediateReconnect: true,
    });

    expect(resumed.resumed).toBe(true);
    expect(resumed.channelsChecked).toBe(2);
    // Replayed: 2 new posts (post-new-1, post-dm-1) + 1 edit (post-before-edited) + 2 reactions (eyes, thumbsup) = 5
    expect(resumed.replayedEvents).toBe(5);
    expect(sockets).toHaveLength(2);
    expect(reconnectDelays).toEqual([0]);
    expect(delaySpy).not.toHaveBeenCalled();

    // Verify synthesized posted payloads are valid MattermostEventPayload envelopes
    expect(receivedPosted).toHaveLength(2);
    const replayedPostIds = receivedPosted.map((raw) => {
      const parsed = parseMattermostEventPayload(raw);
      expect(parsed?.event).toBe("posted");
      return parseMattermostPost(parsed?.data?.post)?.id;
    });
    expect(replayedPostIds).toEqual(["post-new-1", "post-dm-1"]);

    // Verify edit replay (not duplicated as posted)
    expect(receivedEdited.map((post) => post.id)).toEqual(["post-before-edited"]);

    // Verify reaction replays (ignoring bot reaction and pre-sleep reaction)
    expect(receivedReactions).toHaveLength(2);
    expect(
      receivedReactions.map((payload) => {
        const reaction = payload.data?.reaction;
        if (typeof reaction !== "string") {
          throw new Error("Expected a serialized Mattermost reaction");
        }
        const parsed = JSON.parse(reaction) as MattermostReaction;
        return `${parsed.post_id}:${parsed.user_id}:${parsed.emoji_name}`;
      }),
    ).toEqual(["post-before-edited:user-4:eyes", "post-new-1:user-3:thumbsup"]);

    // 3. Re-running resume with the same window deduplicates already-replayed posts & reactions
    receivedPosted.length = 0;
    receivedReactions.length = 0;
    receivedEdited.length = 0;
    const secondResume = await controller.resume({
      sinceMs: sleptAtMs,
      lastSeenPostByChannel: suspended.lastSeenPostByChannel,
      immediateReconnect: true,
    });
    expect(secondResume.resumed).toBe(true);
    expect(receivedPosted).toEqual([]);
    expect(receivedReactions).toEqual([]);
    expect(receivedEdited).toEqual([]);
    expect((await controller.suspend()).lastSeenPostByChannel["ch-existing"]).toBe("post-new-1");

    outerAbort.abort();
    controller.dispose();
    await monitorPromise;
  });
});
