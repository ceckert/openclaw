import { validateCronGetParams } from "../../../packages/gateway-protocol/src/index.js";
import { scopedCronJobHandler } from "./cron-job-access.js";
import { cronJobReadViewForCaller } from "./cron-restore-authority.js";

export const cronGetHandler = scopedCronJobHandler(
  "cron.get",
  validateCronGetParams,
  ({ respond, client }, { job }) => respond(true, cronJobReadViewForCaller(job, client), undefined),
  {
    allowCurrentJob: true,
    checkVisibility: true,
    // Shipped CLI matchers parse this wording for name lookup fallback.
    preserveCronGetWireMessage: true,
  },
);
