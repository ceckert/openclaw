import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  fetchMattermostChannelPosts,
  fetchMattermostPostReactions,
  fetchMattermostTeamChannels,
  fetchMattermostUserChannels,
  fetchMattermostUserTeams,
  type MattermostChannel,
  type MattermostClient,
  type MattermostPost,
  type MattermostReaction,
} from "./client.js";
import {
  parseMattermostEventPayload,
  parseMattermostPost,
  type MattermostEventPayload,
} from "./monitor-websocket.js";
import type { RuntimeEnv } from "./runtime-api.js";

const MAX_SEEN_IDS = 10_000;
const SUSPEND_CLOSE_TIMEOUT_MS = 2_000;
const DEFAULT_RECONNECT_TIMEOUT_MS = 15_000;

export type MattermostSuspendResult = {
  suspended: boolean;
  suspendedAtMs: number;
  lastSeenPostByChannel: Record<string, string>;
};

export type MattermostResumeParams = {
  sinceMs: number;
  lastSeenPostByChannel?: Record<string, string>;
  immediateReconnect?: boolean;
};

export type MattermostResumeResult = {
  resumed: boolean;
  reconnectedMs: number;
  channelsChecked: number;
  replayedEvents: number;
};

type Deferred<T = void> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function addBounded(set: Set<string>, value: string): void {
  if (set.has(value)) {
    return;
  }
  if (set.size >= MAX_SEEN_IDS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) {
      set.delete(oldest);
    }
  }
  set.add(value);
}

function raceWithTimeoutAndAbort(
  promise: Promise<void>,
  timeoutMs: number,
  abortSignal?: AbortSignal,
): Promise<void> {
  if (abortSignal?.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      abortSignal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    abortSignal?.addEventListener("abort", finish, { once: true });
    void promise.then(finish, finish);
  });
}

export async function enumerateMattermostBotChannels(
  client: MattermostClient,
  botUserId: string,
): Promise<MattermostChannel[]> {
  const channelsById = new Map<string, MattermostChannel>();
  const recordChannel = (channel: MattermostChannel) => {
    const id = normalizeOptionalString(channel.id);
    if (id && !channelsById.has(id)) {
      channelsById.set(id, { ...channel, id });
    }
  };

  let teamsError: unknown;
  try {
    const teams = await fetchMattermostUserTeams(client, botUserId);
    for (const team of teams) {
      const teamId = normalizeOptionalString(team.id);
      if (!teamId) {
        continue;
      }
      try {
        const teamChannels = await fetchMattermostTeamChannels(client, botUserId, teamId);
        for (const channel of teamChannels) {
          recordChannel(channel);
        }
      } catch {
        continue;
      }
    }
  } catch (error) {
    teamsError = error;
  }

  try {
    const userChannels = await fetchMattermostUserChannels(client, botUserId);
    for (const channel of userChannels) {
      recordChannel(channel);
    }
  } catch (error) {
    if (channelsById.size === 0 && teamsError) {
      throw error;
    }
  }

  return [...channelsById.values()];
}

export type MattermostSleepController = {
  readonly accountId: string;
  isSuspended: () => boolean;
  beginConnectAttempt: () => AbortSignal;
  endConnectAttempt: () => void;
  onAuthenticated: () => void;
  waitWhilePaused: () => Promise<void>;
  consumeImmediateReconnect: () => boolean;
  recordIncomingRawEvent: (rawEvent: string) => void;
  recordEditedPost: (post: MattermostPost) => void;
  suspend: () => Promise<MattermostSuspendResult>;
  resume: (params: MattermostResumeParams) => Promise<MattermostResumeResult>;
  dispose: () => void;
};

export function createMattermostSleepController(opts: {
  accountId: string;
  client: MattermostClient;
  botUserId: string;
  outerAbortSignal?: AbortSignal;
  onPosted: (rawEvent: string) => Promise<void>;
  onEdited: (post: MattermostPost) => void;
  onReaction: (payload: MattermostEventPayload) => Promise<void>;
  runtime: Pick<RuntimeEnv, "log" | "error">;
  nowMs?: () => number;
  reconnectTimeoutMs?: number;
}): MattermostSleepController {
  const nowMs = opts.nowMs ?? Date.now;
  const reconnectTimeoutMs = opts.reconnectTimeoutMs ?? DEFAULT_RECONNECT_TIMEOUT_MS;
  const lastSeenPostByChannel = new Map<string, string>();
  const seenPostIds = new Set<string>();
  const seenReactionKeys = new Set<string>();

  let suspended = false;
  let suspendedAtMs = 0;
  let authenticated = false;
  let immediateReconnectPending = false;
  let attemptInFlight = false;
  let attemptAbort: AbortController | undefined;
  let attemptClosedDeferred: Deferred | undefined;
  let resumeDeferred: Deferred | undefined;
  let authenticatedDeferred: Deferred | undefined;

  const onOuterAbort = () => {
    attemptAbort?.abort();
    resumeDeferred?.resolve();
    authenticatedDeferred?.resolve();
    attemptClosedDeferred?.resolve();
  };
  opts.outerAbortSignal?.addEventListener("abort", onOuterAbort, { once: true });

  const recordPost = (channelId: string | undefined, postId: string | undefined) => {
    const normalizedPostId = normalizeOptionalString(postId);
    if (!normalizedPostId) {
      return;
    }
    addBounded(seenPostIds, normalizedPostId);
    const normalizedChannelId = normalizeOptionalString(channelId);
    if (normalizedChannelId) {
      lastSeenPostByChannel.set(normalizedChannelId, normalizedPostId);
    }
  };

  return {
    accountId: opts.accountId,
    isSuspended: () => suspended,
    beginConnectAttempt: () => {
      attemptInFlight = true;
      authenticated = false;
      attemptAbort = new AbortController();
      attemptClosedDeferred = createDeferred();
      return attemptAbort.signal;
    },
    endConnectAttempt: () => {
      attemptInFlight = false;
      authenticated = false;
      attemptAbort = undefined;
      attemptClosedDeferred?.resolve();
      attemptClosedDeferred = undefined;
    },
    onAuthenticated: () => {
      authenticated = true;
      authenticatedDeferred?.resolve();
      authenticatedDeferred = undefined;
    },
    waitWhilePaused: async () => {
      const shouldWait = () => suspended && !opts.outerAbortSignal?.aborted;
      while (shouldWait()) {
        resumeDeferred ??= createDeferred();
        await resumeDeferred.promise;
      }
    },
    consumeImmediateReconnect: () => {
      if (!immediateReconnectPending) {
        return false;
      }
      immediateReconnectPending = false;
      return true;
    },
    recordIncomingRawEvent: (rawEvent: string) => {
      const payload = parseMattermostEventPayload(rawEvent);
      if (!payload || payload.event !== "posted") {
        return;
      }
      const post = parseMattermostPost(payload.data?.post);
      if (!post) {
        return;
      }
      const channelId =
        normalizeOptionalString(post.channel_id) ??
        normalizeOptionalString(payload.data?.channel_id) ??
        normalizeOptionalString(payload.broadcast?.channel_id);
      recordPost(channelId, post.id);
    },
    recordEditedPost: (post: MattermostPost) => {
      recordPost(post.channel_id ?? undefined, post.id);
    },
    suspend: async () => {
      if (!suspended) {
        suspended = true;
        suspendedAtMs = nowMs();
        authenticated = false;
        resumeDeferred = createDeferred();
        if (attemptInFlight) {
          const closing = attemptClosedDeferred?.promise ?? Promise.resolve();
          attemptAbort?.abort();
          await raceWithTimeoutAndAbort(closing, SUSPEND_CLOSE_TIMEOUT_MS, opts.outerAbortSignal);
        }
      }

      try {
        const channels = await enumerateMattermostBotChannels(opts.client, opts.botUserId);
        for (const channel of channels) {
          if (lastSeenPostByChannel.has(channel.id)) {
            continue;
          }
          try {
            const latest = await fetchMattermostChannelPosts(opts.client, channel.id, {
              limit: 1,
            });
            const latestPost = latest.messages[0];
            if (latestPost?.id) {
              recordPost(channel.id, latestPost.id);
            }
          } catch {
            continue;
          }
        }
      } catch (error) {
        opts.runtime.error?.(
          `mattermost suspend channel snapshot failed (${opts.accountId}): ${String(error)}`,
        );
      }

      return {
        suspended: true,
        suspendedAtMs,
        lastSeenPostByChannel: Object.fromEntries(lastSeenPostByChannel),
      };
    },
    resume: async (params: MattermostResumeParams) => {
      const reconnectStart = nowMs();
      const effectiveLastSeen = new Map<string, string>(lastSeenPostByChannel);
      if (params.lastSeenPostByChannel) {
        for (const [channelId, postId] of Object.entries(params.lastSeenPostByChannel)) {
          const normalizedChannelId = normalizeOptionalString(channelId);
          const normalizedPostId = normalizeOptionalString(postId);
          if (normalizedChannelId && normalizedPostId) {
            effectiveLastSeen.set(normalizedChannelId, normalizedPostId);
            addBounded(seenPostIds, normalizedPostId);
            lastSeenPostByChannel.set(normalizedChannelId, normalizedPostId);
          }
        }
      }

      if (params.immediateReconnect === true) {
        immediateReconnectPending = true;
      }

      const wasSuspended = suspended;
      suspended = false;
      if (wasSuspended || !authenticated) {
        authenticatedDeferred = createDeferred();
        const wake = resumeDeferred;
        resumeDeferred = undefined;
        wake?.resolve();
        await raceWithTimeoutAndAbort(
          authenticatedDeferred.promise,
          reconnectTimeoutMs,
          opts.outerAbortSignal,
        );
      }
      const reconnectedMs = Math.max(0, nowMs() - reconnectStart);

      const channels = await enumerateMattermostBotChannels(opts.client, opts.botUserId);
      let channelsChecked = 0;
      let replayedEvents = 0;

      for (const channel of channels) {
        channelsChecked += 1;
        let posts: MattermostPost[];
        try {
          const response = await fetchMattermostChannelPosts(opts.client, channel.id, {
            since: params.sinceMs,
            limit: 200,
          });
          posts = response.messages;
        } catch (error) {
          opts.runtime.error?.(
            `mattermost resume backfill failed for channel ${channel.id}: ${String(error)}`,
          );
          continue;
        }

        const chronological = posts.toSorted((left, right) => {
          const leftAt = typeof left.create_at === "number" ? left.create_at : 0;
          const rightAt = typeof right.create_at === "number" ? right.create_at : 0;
          return leftAt - rightAt;
        });
        const lastSeenForChannel = effectiveLastSeen.get(channel.id);

        for (const post of chronological) {
          const postId = normalizeOptionalString(post.id);
          if (!postId) {
            continue;
          }

          let reactions: MattermostReaction[] = [];
          if (Array.isArray(post.metadata?.reactions)) {
            reactions = post.metadata.reactions;
          } else if (post.has_reactions === true) {
            try {
              reactions = await fetchMattermostPostReactions(opts.client, postId);
            } catch {
              reactions = [];
            }
          }

          for (const reaction of reactions) {
            const reactionUserId = normalizeOptionalString(reaction.user_id);
            const emojiName = normalizeOptionalString(reaction.emoji_name);
            if (!reactionUserId || !emojiName || reactionUserId === opts.botUserId) {
              continue;
            }
            if (typeof reaction.create_at === "number" && reaction.create_at < params.sinceMs) {
              continue;
            }
            const reactionKey = `${postId}:${reactionUserId}:${emojiName}`;
            if (seenReactionKeys.has(reactionKey)) {
              continue;
            }
            addBounded(seenReactionKeys, reactionKey);
            const reactionPayload: MattermostEventPayload = {
              event: "reaction_added",
              data: {
                reaction: JSON.stringify({
                  user_id: reactionUserId,
                  post_id: postId,
                  emoji_name: emojiName,
                }),
                channel_id: channel.id,
              },
              broadcast: {
                channel_id: channel.id,
                ...(channel.team_id ? { team_id: channel.team_id } : {}),
              },
            };
            await opts.onReaction(reactionPayload);
            replayedEvents += 1;
          }

          if (typeof post.delete_at === "number" && post.delete_at > 0) {
            continue;
          }

          const senderId = normalizeOptionalString(post.user_id);
          if (!senderId || senderId === opts.botUserId) {
            continue;
          }

          const alreadySeen = postId === lastSeenForChannel || seenPostIds.has(postId);
          const createdBeforeSleep =
            typeof post.create_at === "number" && post.create_at < params.sinceMs;

          if (alreadySeen || createdBeforeSleep) {
            if (typeof post.edit_at === "number" && post.edit_at >= params.sinceMs) {
              opts.onEdited({ ...post, channel_id: post.channel_id ?? channel.id });
              replayedEvents += 1;
            }
            continue;
          }

          recordPost(channel.id, postId);
          const normalizedPost: MattermostPost = {
            ...post,
            channel_id: post.channel_id ?? channel.id,
          };
          const payload: MattermostEventPayload = {
            event: "posted",
            data: {
              post: JSON.stringify(normalizedPost),
              channel_id: channel.id,
              ...(channel.name ? { channel_name: channel.name } : {}),
              ...(channel.display_name ? { channel_display_name: channel.display_name } : {}),
              ...(channel.type ? { channel_type: channel.type } : {}),
              ...(channel.team_id ? { team_id: channel.team_id } : {}),
            },
            broadcast: {
              channel_id: channel.id,
              ...(channel.team_id ? { team_id: channel.team_id } : {}),
            },
          };
          await opts.onPosted(JSON.stringify(payload));
          replayedEvents += 1;
        }
      }

      return {
        resumed: true,
        reconnectedMs,
        channelsChecked,
        replayedEvents,
      };
    },
    dispose: () => {
      opts.outerAbortSignal?.removeEventListener("abort", onOuterAbort);
      onOuterAbort();
    },
  };
}

const activeSleepControllers = new Map<string, MattermostSleepController>();

export function registerMattermostSleepController(
  controller: MattermostSleepController,
): () => void {
  activeSleepControllers.set(controller.accountId, controller);
  return () => {
    if (activeSleepControllers.get(controller.accountId) === controller) {
      activeSleepControllers.delete(controller.accountId);
    }
    controller.dispose();
  };
}

export async function suspendMattermostMonitors(): Promise<MattermostSuspendResult> {
  const controllers = [...activeSleepControllers.values()];
  if (controllers.length === 0) {
    return {
      suspended: true,
      suspendedAtMs: Date.now(),
      lastSeenPostByChannel: {},
    };
  }
  const mergedLastSeen: Record<string, string> = {};
  let suspendedAtMs = 0;
  for (const controller of controllers) {
    const result = await controller.suspend();
    suspendedAtMs = Math.max(suspendedAtMs, result.suspendedAtMs);
    Object.assign(mergedLastSeen, result.lastSeenPostByChannel);
  }
  return {
    suspended: true,
    suspendedAtMs: suspendedAtMs || Date.now(),
    lastSeenPostByChannel: mergedLastSeen,
  };
}

export async function resumeMattermostMonitors(
  params: MattermostResumeParams,
): Promise<MattermostResumeResult> {
  const controllers = [...activeSleepControllers.values()];
  if (controllers.length === 0) {
    return {
      resumed: true,
      reconnectedMs: 0,
      channelsChecked: 0,
      replayedEvents: 0,
    };
  }
  let reconnectedMs = 0;
  let channelsChecked = 0;
  let replayedEvents = 0;
  for (const controller of controllers) {
    const result = await controller.resume(params);
    reconnectedMs = Math.max(reconnectedMs, result.reconnectedMs);
    channelsChecked += result.channelsChecked;
    replayedEvents += result.replayedEvents;
  }
  return {
    resumed: true,
    reconnectedMs,
    channelsChecked,
    replayedEvents,
  };
}
