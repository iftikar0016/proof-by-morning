#!/usr/bin/env bash
# The restart test for the video: starts `pbm run --fake` on a scratch copy of the practice project, waits until the fix
# has started, kill -9s the pbm process, shows that no fake Tirion is left, restarts the night and prints the resumed run.
# Fakes only: no network, no real Tirion. Needs `npm run build` first, since it runs dist/cli/pbm.js.
#
#   scripts/pull-the-plug.sh

ROOT=$(cd "$(dirname "$0")/.." && pwd)
PBM="$ROOT/dist/cli/pbm.js"
WORLD="$ROOT/scripts/pull-the-plug-world.mjs"
AGENTS="$ROOT/test/fixtures/agents/default.json"

if [ ! -f "$PBM" ]; then
  echo "pull-the-plug: $PBM is missing; run npm run build first" >&2
  exit 1
fi

SCRATCH=$(mktemp -d "${TMPDIR:-/tmp}/pbm-plug.XXXXXX")
node "$WORLD" build "$SCRATCH" > "$SCRATCH/world.txt" || exit 1
DIR=$(sed -n 's/^dir //p' "$SCRATCH/world.txt")
CONFIG=$(sed -n 's/^config //p' "$SCRATCH/world.txt")
STATE=$(sed -n 's/^state //p' "$SCRATCH/world.txt")
RUNS=$(sed -n 's/^runs //p' "$SCRATCH/world.txt")
HANG=$(sed -n 's/^hang //p' "$SCRATCH/world.txt")
echo "scratch: $SCRATCH"

# The environment the world's own runs get (see test/helpers/pbm-world.ts).
export HOME="$DIR"
export FAKE_AGENT_SCRIPT="$AGENTS"
export FAKE_TIRION_SCRIPT="$HANG"

fix_started() {
  [ -f "$STATE/current-night" ] || return 1
  EVENTS="$RUNS/$(cat "$STATE/current-night")/events.jsonl"
  grep 'step.started' "$EVENTS" 2>/dev/null | grep -q '"fix"'
}

(cd "$DIR" && exec node "$PBM" run --config "$CONFIG" --fake) > "$SCRATCH/run1.log" 2>&1 &
PBM_PID=$!
echo "pbm run pid $PBM_PID"

tries=0
until fix_started; do
  tries=$((tries + 1))
  if [ "$tries" -gt 240 ]; then
    echo "pull-the-plug: the fix did not start within 120 s" >&2
    kill -9 "$PBM_PID" 2>/dev/null
    exit 1
  fi
  sleep 0.5
done

# The hanging fake Tirion is the second call; wait until its pid is recorded.
tries=0
until node "$WORLD" pids "$SCRATCH" | grep -q '^tirion '; do
  tries=$((tries + 1))
  if [ "$tries" -gt 60 ]; then
    echo "pull-the-plug: the hanging fake Tirion did not start" >&2
    kill -9 "$PBM_PID" 2>/dev/null
    exit 1
  fi
  sleep 0.5
done

PIDS=$(node "$WORLD" pids "$SCRATCH" | awk '{print $2}')
echo "kill -9 pbm pid $PBM_PID (fix running)"
kill -9 "$PBM_PID"
wait "$PBM_PID" 2>/dev/null

# Within 3 s the fake Tirion and its guard must be gone.
gone=0
tries=0
while [ "$gone" -eq 0 ]; do
  gone=1
  for p in $PIDS; do
    if kill -0 "$p" 2>/dev/null; then
      gone=0
    fi
  done
  tries=$((tries + 1))
  if [ "$tries" -gt 6 ]; then
    break
  fi
  sleep 0.5
done
if [ "$gone" -eq 1 ]; then
  echo "no fake Tirion left (pids: $PIDS)"
else
  echo "FAILED: a fake Tirion is still alive (pids: $PIDS)"
fi

echo "restart pbm run"
(cd "$DIR" && exec node "$PBM" run --config "$CONFIG" --fake) > "$SCRATCH/run2.log" 2>&1
RESTART_STATUS=$?
echo "restart exit $RESTART_STATUS"

echo "resumed run log:"
node "$WORLD" log "$SCRATCH" night.resumed
node "$WORLD" check "$SCRATCH" "$PBM_PID"
CHECK_STATUS=$?

echo "scratch kept at $SCRATCH"
if [ "$RESTART_STATUS" -ne 0 ] || [ "$CHECK_STATUS" -ne 0 ] || [ "$gone" -ne 1 ]; then
  exit 1
fi
exit 0
