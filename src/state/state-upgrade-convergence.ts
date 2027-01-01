import { resolveRuntimeServiceBuildId, resolveRuntimeServiceCommit } from "../version.js";

export const CONVERGED_BUILD_KEY = "state.upgrade.convergedBuild";

export function resolveConvergenceBuildId() {
  return resolveRuntimeServiceBuildId() ?? resolveRuntimeServiceCommit();
}
