import { persistSessionTranscriptTurn } from "../config/sessions/session-accessor.transcript-turn.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { createPluginRuntime } from "../plugins/runtime/index.js";
import type {
  RuntimeSessionFactsSelection,
  RuntimeSessionFactsSelectionResult,
} from "../plugins/runtime/types-session-facts.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createFixture, sessionKey } from "./control-ui-session-pr-access.test-support.js";
import { createRequestGatewayMethodRegistry } from "./server-methods.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";

export type Fixture = Awaited<ReturnType<typeof createFixture>>;
let state: Awaited<ReturnType<typeof createOpenClawTestState>> | undefined;
export const runtime = createPluginRuntime();
export const observerDigest = {
  health: "done" as const,
  headline: "Ready for review",
  assessment: "The change is complete and awaits review.",
  revision: 3,
};

export async function cleanupSessionFactsFixture() {
  await state?.cleanup();
}

export async function withFixture(
  run: (fixture: Fixture, facts: ReturnType<typeof bindFacts>) => Promise<void>,
  initialSessionPatch?: Parameters<typeof createFixture>[2],
) {
  state ??= await createOpenClawTestState({ scenario: "minimal" });
  state.applyEnv();
  const work = new AsyncWorkScope();
  let fixture: Fixture | undefined;
  try {
    await work.track(async () => {
      fixture = await createFixture("operator.read", false, {
        worktree: worktree("facts-worktree"),
        label: "Review the change",
        lifecycleRevision: "current-generation",
        status: "done",
        lastActivityAt: 1,
        observerDigest: { ...observerDigest, sessionKey, updatedAt: 10 },
        ...initialSessionPatch,
      });
      const methodRegistry = createRequestGatewayMethodRegistry();
      fixture.context.getGatewayMethodRegistry = () => methodRegistry;
      try {
        await run(fixture, bindFacts(fixture));
      } finally {
        await fixture.close();
      }
    });
  } finally {
    try {
      await work.drain();
    } finally {
      await fixture?.removeSessions();
    }
  }
}

export function bindFacts(fixture: Fixture) {
  function inScope<T>(run: () => T, client: Fixture["client"] | undefined) {
    return withPluginRuntimeGatewayRequestScope(
      {
        context: fixture.context,
        client,
        isWebchatConnect: () => false,
        pluginId: "workboard",
        pluginOrigin: "bundled",
      },
      run,
    );
  }
  function consume<T>(
    run: (snapshot: RuntimeSessionFactsSelectionResult) => Promise<T>,
    client = fixture.client,
    selection: RuntimeSessionFactsSelection = { archived: false, sortBy: "activity" },
  ) {
    return inScope(() => runtime.gateway.withSessionFacts(selection, run), client);
  }
  return {
    inScope,
    consume,
    read: (sessionKeys: readonly string[] = [sessionKey], service = false) =>
      inScope(
        () => runtime.gateway.readSessionFacts({ sessionKeys }),
        service ? undefined : fixture.client,
      ),
    selected: (selection: RuntimeSessionFactsSelection = {}, client = fixture.client) =>
      consume(async (snapshot) => snapshot, client, {
        archived: false,
        sortBy: "activity",
        ...selection,
      }),
    getProjection: () => getSessionRowProjection(fixture.context)!,
    commitPreview: (content: string) =>
      persistSessionTranscriptTurn(
        { agentId: "main", sessionKey, sessionId: fixture.sessionId },
        {
          config: fixture.cfg,
          messages: [{ message: { role: "assistant", content } }],
          touchSessionEntry: false,
          updateMode: "none",
        },
      ),
  };
}
export const worktree = (id: string, branch = "change") => ({
  id,
  branch,
  repoRoot: "/synthetic/repository",
});
