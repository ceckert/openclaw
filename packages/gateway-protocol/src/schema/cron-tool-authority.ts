import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";
import { stringLiteralUnion } from "./string-literal-union.js";

const NonBlankString = Type.String({ minLength: 1, pattern: "\\S" });
export const CronScheduledToolPolicySchema = Type.Union([
  closedObject({ version: Type.Literal(1), mode: Type.Literal("trusted") }),
  closedObject({
    version: Type.Literal(1),
    mode: Type.Literal("account"),
    ownerSessionKey: NonEmptyString,
    ownerAccountId: NonEmptyString,
  }),
]);
const CronScheduledToolCallerOriginSchema = Type.Union([
  closedObject({ kind: Type.Literal("external"), channel: NonBlankString }),
  closedObject({ kind: Type.Literal("local") }),
  closedObject({ kind: Type.Literal("unknown") }),
]);
/** Recorded creator of a scheduled tool cap; operator-only on read and on restoring cron.add. */
export const CronToolsAllowProvenanceSchema = closedObject({
  version: Type.Literal(1),
  source: stringLiteralUnion(["final-executable-surface", "authenticated-requester"]),
  callerOrigin: Type.Optional(CronScheduledToolCallerOriginSchema),
  channelRequester: Type.Optional(
    closedObject({
      version: Type.Literal(1),
      channel: NonBlankString,
      accountId: NonBlankString,
      senderId: NonBlankString,
    }),
  ),
});
