import type { SessionEntry } from "../config/sessions.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";

export function isChannelSessionMember(params: {
  target: {
    canonicalKey: string;
    entry: Pick<SessionEntry, "createdVia" | "visibility" | "incognito">;
  };
  identityId: string | undefined;
  isMember?: boolean;
}): boolean {
  const { target, identityId } = params;
  return Boolean(
    identityId &&
    target.entry.createdVia === "channel" &&
    target.entry.incognito !== true &&
    !isIncognitoSessionKey(target.canonicalKey) &&
    (target.entry.visibility ?? "shared") !== "draft" &&
    params.isMember === true,
  );
}
