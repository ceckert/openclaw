import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import type { DeliveryQueueEntryState } from "../delivery-queue-sqlite.types.js";

export type OutboundDeliveryAgentRef = Partial<DeliveryQueueEntryState> & {
  deliveryCompletion?: unknown;
  session?: unknown;
  mirror?: unknown;
};

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function outboundDeliveryAgentIds(entry: OutboundDeliveryAgentRef): string[] {
  const completion = asNullableRecord(entry.deliveryCompletion);
  const session = asNullableRecord(entry.session);
  const mirror = asNullableRecord(entry.mirror);
  const completionAgentId =
    completion && completion.kind !== "plugin-notice"
      ? readNonEmptyString(completion.agentId)
      : undefined;
  const ids = [
    completionAgentId,
    readNonEmptyString(session?.agentId),
    readNonEmptyString(mirror?.agentId),
  ];
  if (completion?.kind === "pending-final" && !completionAgentId) {
    const sessionKey = readNonEmptyString(completion.sessionKey);
    if (sessionKey) {
      ids.push(parseAgentSessionKey(sessionKey)?.agentId);
    }
  }
  return [...new Set(ids.flatMap((id) => (id?.trim() ? [normalizeAgentId(id)] : [])))];
}
