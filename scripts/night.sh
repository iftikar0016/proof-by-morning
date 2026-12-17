#!/bin/sh
# Runs a whole night: `pbm run`, started again when it dies, until the night is over.
#
#   scripts/night.sh [--config <path>] [--env-file <path>] [--fake] [--allow-local-tests]
#
# --config            the pbm config (default pbm.config.json in the current folder)
# --env-file          a file of NAME=value lines that node loads for pbm (node reads it; this script never does and never prints it)
# --fake              pass --fake to pbm run (stand-ins for every service; no keys)
# --allow-local-tests pass --allow-local-tests to pbm run
#
# A start is a resume, so when pbm run ends with a code other than 0 (done), 3 (already running), 4 (config or base commit
# changed), 5 (stopped for good) or 130 (interrupted), this script waits 60 s and starts it again, at most 10 times and never after
# the night's deadline. Everything pbm prints goes to the terminal and is appended to <runs>/<night>/stdout.log once the night's
# name is known. Ctrl+C or SIGTERM ends pbm cleanly (the night can be resumed later), and nothing is started again.
# On macOS the machine is kept awake with `caffeinate -i` while this script runs.
#
# PBM_NIGHT_RETRY_SECONDS changes the 60 s wait (for tests).

set -u

MAX_RESTARTS=10
WAIT=${PBM_NIGHT_RETRY_SECONDS:-60}
case $WAIT in
  '' | *[!0-9]*)
    echo "night.sh: PBM_NIGHT_RETRY_SECONDS needs a whole number" >&2
    exit 2
    ;;
esac

usage() {
  echo "usage: scripts/night.sh [--config <path>] [--env-file <path>] [--fake] [--allow-local-tests]" >&2
}

ROOT=$(cd "$(dirname "$0")/.." && pwd)
CLI="$ROOT/dist/cli/pbm.js"
CONFIG=pbm.config.json
ENVFILE=""
FAKE=0
LOCAL=0

while [ "$#" -gt 0 ]; do
  case $1 in
    --config | --env-file)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        usage
        exit 2
      fi
      if [ "$1" = "--config" ]; then
        CONFIG=$2
      else
        ENVFILE=$2
      fi
      shift 2
      ;;
    --fake)
      FAKE=1
      shift
      ;;
    --allow-local-tests)
      LOCAL=1
      shift
      ;;
    *)
      usage
      exit 2
      ;;
  esac
done

if [ ! -f "$CLI" ]; then
  echo "night.sh: $CLI is missing; run npm run build first" >&2
  exit 1
fi
if [ ! -f "$CONFIG" ]; then
  echo "night.sh: the config $CONFIG does not exist" >&2
  exit 1
fi
if [ -n "$ENVFILE" ] && [ ! -f "$ENVFILE" ]; then
  echo "night.sh: the env file $ENVFILE does not exist" >&2
  exit 1
fi

set -- run --config "$CONFIG"
if [ "$FAKE" -eq 1 ]; then
  set -- "$@" --fake
fi
if [ "$LOCAL" -eq 1 ]; then
  set -- "$@" --allow-local-tests
fi

# The folders the config names (the same defaults as the schema); a relative one is relative to the config's folder, as in pbm.
PATHS=$(node -e '
const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const p = c.paths ?? {};
console.log((p.state ?? ".pbm") + "\n" + (p.runs ?? "runs"));
' "$CONFIG") || {
  echo "night.sh: cannot read the config $CONFIG" >&2
  exit 1
}
STATE=$(printf '%s\n' "$PATHS" | sed -n 1p)
RUNS=$(printf '%s\n' "$PATHS" | sed -n 2p)
CONFIGDIR=$(cd "$(dirname "$CONFIG")" && pwd)
case $STATE in
  /*) ;;
  *) STATE="$CONFIGDIR/$STATE" ;;
esac
case $RUNS in
  /*) ;;
  *) RUNS="$CONFIGDIR/$RUNS" ;;
esac

TMPD=$(mktemp -d "${TMPDIR:-/tmp}/pbm-night.XXXXXX") || exit 1
OUT="$TMPD/out"
MARK="$TMPD/mark"
PID=""
TAILPID=""
SLEEPPID=""
CAFFPID=""
STOP=0
LOGFILE=""

cleanup() {
  if [ -n "$TAILPID" ]; then
    kill "$TAILPID" 2>/dev/null
  fi
  if [ -n "$CAFFPID" ]; then
    kill "$CAFFPID" 2>/dev/null
  fi
  rm -rf "$TMPD"
}
trap cleanup EXIT

# Ctrl+C reaches pbm by itself (same terminal group); a second signal would end it at once, so INT is passed on only if pbm is
# still there after a moment. TERM is passed on at once.
on_signal() {
  STOP=1
  if [ -n "$SLEEPPID" ]; then
    kill "$SLEEPPID" 2>/dev/null
  fi
  if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
    if [ "$1" = "INT" ]; then
      waited=0
      while [ "$waited" -lt 2 ] && kill -0 "$PID" 2>/dev/null; do
        sleep 1
        waited=$((waited + 1))
      done
    fi
    if kill -0 "$PID" 2>/dev/null; then
      kill -s "$1" "$PID" 2>/dev/null
    fi
  fi
}
trap 'on_signal INT' INT
trap 'on_signal TERM' TERM

say() {
  echo "night.sh: $*"
  if [ -n "$LOGFILE" ]; then
    echo "night.sh: $*" >>"$LOGFILE"
  fi
}

if [ "$(uname)" = "Darwin" ] && command -v caffeinate >/dev/null 2>&1; then
  caffeinate -i -w "$$" >/dev/null 2>&1 &
  CAFFPID=$!
fi

start_pbm() {
  if [ -n "$ENVFILE" ]; then
    node --env-file="$ENVFILE" "$CLI" "$@" >"$OUT" 2>&1 &
  else
    node "$CLI" "$@" >"$OUT" 2>&1 &
  fi
  PID=$!
}

# The log file of the night this run worked on: the night named by current-night, if its events changed since the run started.
night_log() {
  [ -f "$STATE/current-night" ] || return 1
  name=$(cat "$STATE/current-night")
  case $name in
    '' | *[!A-Za-z0-9._-]*) return 1 ;;
  esac
  [ -d "$RUNS/$name" ] || return 1
  [ -f "$RUNS/$name/events.jsonl" ] || return 1
  [ -n "$(find "$RUNS/$name/events.jsonl" -newer "$MARK" 2>/dev/null)" ] || return 1
  LOGFILE="$RUNS/$name/stdout.log"
}

# The moment the night must not start again after, in seconds: the sooner of its deadline and startedAt + night.maxHours. Empty if unknown.
deadline_seconds() {
  node -e '
const fs = require("fs");
const path = require("path");
try {
  const id = fs.readFileSync(path.join(process.argv[1], "current-night"), "utf8").trim();
  const ledger = JSON.parse(fs.readFileSync(path.join(process.argv[1], "nights", id, "ledger.json"), "utf8"));
  const config = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  const hours = (config.night ?? {}).maxHours ?? 8;
  const ms = Math.min(Date.parse(ledger.deadlineAt), Date.parse(ledger.startedAt) + hours * 3600000);
  if (Number.isFinite(ms)) {
    console.log(Math.floor(ms / 1000));
  }
} catch {
  // no night yet
}
' "$STATE" "$CONFIG"
}

past_deadline() {
  limit=$(deadline_seconds)
  [ -n "$limit" ] && [ "$(date +%s)" -ge "$limit" ]
}

RESTARTS=0
CODE=0
while :; do
  : >"$OUT"
  touch "$MARK"
  start_pbm "$@"
  tail -n +1 -f "$OUT" &
  TAILPID=$!
  wait "$PID"
  CODE=$?
  while kill -0 "$PID" 2>/dev/null; do
    wait "$PID"
    CODE=$?
  done
  PID=""
  sleep 1
  kill "$TAILPID" 2>/dev/null
  wait "$TAILPID" 2>/dev/null
  TAILPID=""

  if night_log; then
    {
      printf -- '--- pbm run ended with exit code %s at %s ---\n' "$CODE" "$(date)"
      cat "$OUT"
    } >>"$LOGFILE"
  fi

  if [ "$STOP" -eq 1 ]; then
    say "stopped by a signal; start the script again to resume the night"
    break
  fi
  case $CODE in
    0 | 3 | 4 | 5 | 130) break ;;
  esac
  if [ "$RESTARTS" -ge "$MAX_RESTARTS" ]; then
    say "pbm run ended with exit code $CODE and was already started again $MAX_RESTARTS times: giving up"
    break
  fi
  if past_deadline; then
    say "pbm run ended with exit code $CODE after the night's deadline: not started again"
    break
  fi
  say "pbm run ended with exit code $CODE; starting it again in $WAIT s (a restart is a resume)"
  sleep "$WAIT" &
  SLEEPPID=$!
  wait "$SLEEPPID"
  SLEEPPID=""
  if [ "$STOP" -eq 1 ]; then
    say "stopped by a signal; start the script again to resume the night"
    break
  fi
  if past_deadline; then
    say "the night's deadline came while waiting: not started again"
    break
  fi
  RESTARTS=$((RESTARTS + 1))
done

if [ "$STOP" -eq 1 ]; then
  exit 130
fi
exit "$CODE"
