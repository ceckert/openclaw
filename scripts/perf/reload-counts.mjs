import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { loadavg } from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";
const loop = monitorEventLoopDelay({ resolution: 2 });
loop.enable();
let stats = { manifest: 0, index: 0, ordinary: 0, native: 0 };
let cpu = process.cpuUsage();
const original = fs.realpathSync;
fs.realpathSync = function (...args) {
  stats.ordinary++;
  return original.apply(this, args);
};
fs.realpathSync.native = function (...args) {
  stats.native++;
  return original.native.apply(this, args);
};
syncBuiltinESMExports();
process.benchCount = (key) => {
  stats[key]++;
};
process.benchStats = () => {
  const diff = process.cpuUsage(cpu);
  const result = {
    ...stats,
    cpuMs: (diff.user + diff.system) / 1000,
    peakMiB: process.resourceUsage().maxRSS / 1024,
    load: loadavg()[0],
    loopP95: loop.percentile(95) / 1e6,
    loopMax: loop.max / 1e6,
  };
  loop.reset();
  stats = { manifest: 0, index: 0, ordinary: 0, native: 0 };
  cpu = process.cpuUsage();
  return result;
};
