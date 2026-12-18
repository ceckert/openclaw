#!/bin/bash
set -e
dest="$1"; port="$2"
node --import ./scripts/tsx.mjs scripts/perf/team-shape-fixture.ts --state-dir "$dest" --sessions 12 --agents 6 --runs 0 --approvals 0 --cron 0 --projects 0 --transcript-mib 0 --port "$port"
node --import ./scripts/tsx.mjs scripts/perf/transcript-broadcast-measure.ts --state-dir "$dest" --entry src/entry.ts --scenario plugins.reload --plugins 12 --plugin-update --port "$port" --mock-port "$((port+1))" --clients 1 --runs 1 --rpc-concurrency 1 --warmup-operations 1 --operations 1 --rounds 1 --round-interval-ms 2500 --diagnostics --revision "$(git rev-parse HEAD)"
