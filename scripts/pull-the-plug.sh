#!/usr/bin/env bash
# The restart test for the video: starts `pbm run --fake` on a scratch copy of the practice project, waits until the fix
# has started, kill -9s the pbm process, shows that no fake Tirion is left, restarts the night and prints the resumed run.
# Needs `npm run build` first, since it runs dist/cli/pbm.js.
#
#   scripts/pull-the-plug.sh            run the demo and remove its scratch folder
#   scripts/pull-the-plug.sh --keep     run it and keep the scratch folder, whose path is printed
#
# Ctrl-C ends the pbm process this script started, removes its scratch folder (unless --keep) and exits 130.

set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
PBM="$ROOT/dist/cli/pbm.js"
WORLD="$ROOT/scripts/pull-the-plug-world.mjs"
AGENTS="$ROOT/test/fixtures/agents/default.json"

usage() {
  echo "usage: scripts/pull-the-plug.sh [--keep]" >&2
}

KEEP=0
if [ "$#" -eq 1 ] && [ "$1" = "--keep" ]; then
  KEEP=1
elif [ "$#" -ne 0 ]; then
  usage
  exit 2
fi

echo "GitHub, SonarQube, the AI and Tirion are stand-ins here; the program, the kill and the resume are real."

SCRATCH=""
PBM_PID=""
CLEANED=0

cleanup() {
  if [ "$CLEANED" -eq 1 ]; then
    return 0
  fi
  CLEANED=1
  if [ -n "$PBM_PID" ] && kill -0 "$PBM_PID" 2>/dev/null; then
    kill -TERM "$PBM_PID" 2>/dev/null || true
    sleep 1
    if kill -0 "$PBM_PID" 2>/dev/null; then
      kill -KILL "$PBM_PID" 2>/dev/null || true
    fi
    wait "$PBM_PID" 2>/dev/null || true
  fi
  if [ -n "$SCRATCH" ]; then
    if [ "$KEEP" -eq 1 ]; then
      echo "scratch kept at $SCRATCH"
    else
      rm -rf "$SCRATCH"
    fi
  fi
}

trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

if [ ! -f "$PBM" ]; then
  echo "pull-the-plug: $PBM is missing; run npm run build first" >&2
  exit 1
fi

BASE=${TMPDIR:-/tmp}
BASE=${BASE%/}
SCRATCH=$(mktemp -d "$BASE/pbm-plug.XXXXXX")
node "$WORLD" build "$SCRATCH" > "$SCRATCH/world.txt"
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
  if [ ! -f "$STATE/current-night" ]; then
    return 1
  fi
  EVENTS="$RUNS/$(cat "$STATE/current-night")/events.jsonl"
  STARTED=$(grep 'step.started' "$EVENTS" 2>/dev/null || true)
  case "$STARTED" in
    *'"fix"'*) return 0 ;;
  esac
  return 1
}

# Waits for `until_ok` for at most 60 s; stops at once, with the tail of run1.log, if the pbm process has ended.
wait_for_run1() {
  local what="$1"
  local tries=0
  until "$2"; do
    if ! kill -0 "$PBM_PID" 2>/dev/null; then
      echo "pull-the-plug: pbm ended before $what; tail of run1.log:" >&2
      tail -n 20 "$SCRATCH/run1.log" >&2 || true
      return 1
    fi
    tries=$((tries + 1))
    if [ "$tries" -gt 120 ]; then
      echo "pull-the-plug: $what did not happen within 60 s; tail of run1.log:" >&2
      tail -n 20 "$SCRATCH/run1.log" >&2 || true
      return 1
    fi
    sleep 0.5
  done
  return 0
}

tirion_recorded() {
  [ -n "$(node "$WORLD" pids "$SCRATCH" | awk '$1 == "tirion" { print $2 }' || true)" ]
}

(cd "$DIR" && exec node "$PBM" run --config "$CONFIG" --fake) > "$SCRATCH/run1.log" 2>&1 &
PBM_PID=$!
echo "pbm run pid $PBM_PID"

if ! wait_for_run1 "the fix started" fix_started; then
  exit 1
fi

# The hanging fake Tirion is the second call; wait until its pid is recorded.
if ! wait_for_run1 "the hanging fake Tirion started" tirion_recorded; then
  exit 1
fi

PIDS=$(node "$WORLD" pids "$SCRATCH" | awk '{ out = out (NR > 1 ? " " : "") $2 } END { print out }' || true)
KILLED_PID=$PBM_PID
echo "kill -9 pbm pid $KILLED_PID (fix running)"
kill -9 "$KILLED_PID" 2>/dev/null || true
wait "$KILLED_PID" 2>/dev/null || true
PBM_PID=""

# Within 3 s the fake Tirion and its guard must be gone.
GONE=0
for _ in 1 2 3 4 5 6; do
  GONE=1
  for p in $PIDS; do
    if kill -0 "$p" 2>/dev/null; then
      GONE=0
    fi
  done
  if [ "$GONE" -eq 1 ]; then
    break
  fi
  sleep 0.5
done
if [ "$GONE" -eq 1 ]; then
  echo "no fake Tirion left (pids: $PIDS)"
else
  echo "FAILED: a fake Tirion is still alive (pids: $PIDS)"
fi

echo "restart pbm run"
(cd "$DIR" && exec node "$PBM" run --config "$CONFIG" --fake) > "$SCRATCH/run2.log" 2>&1 &
PBM_PID=$!
RESTART_STATUS=0
wait "$PBM_PID" || RESTART_STATUS=$?
PBM_PID=""
echo "restart exit $RESTART_STATUS"

echo "resumed run log:"
node "$WORLD" log "$SCRATCH" night.resumed || true
CHECK_STATUS=0
node "$WORLD" check "$SCRATCH" "$KILLED_PID" || CHECK_STATUS=$?

if [ "$RESTART_STATUS" -ne 0 ] || [ "$CHECK_STATUS" -ne 0 ] || [ "$GONE" -ne 1 ]; then
  exit 1
fi
exit 0
