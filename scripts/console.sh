#!/usr/bin/env bash
#
# Manual lifecycle helper for the MCP HTTP server + web console.
#
# The systemd user unit (ssh-mcp-console.service) is the recommended way to run
# this on a machine that stays up. This script is for everyone else: a foreground
# run while debugging, or a quick background instance without touching systemd.
#
# Usage:
#   scripts/console.sh <command> [options]
#
# Commands:
#   fg | run        Run in the foreground (Ctrl+C stops it) - default
#   start | up      Run in the background, write a pid file and a log file
#   stop | down     Stop the background instance started by "start"
#   restart         stop + start
#   status          Show whether the background instance is running and healthy
#   logs            Follow the background instance's log
#   build           Rebuild TypeScript + copy web assets, then exit
#   url             Print the console URL
#
# Options:
#   -p, --port <port>        Listen port            (default: 3000, env SSH_MCP_PORT)
#   -H, --host <host>        Bind address           (default: 127.0.0.1, env SSH_MCP_HOST)
#   -c, --config <path>      SSH servers JSON       (default: ./servers.json)
#       --mcp-path <path>    MCP endpoint path      (default: /mcp)
#       --token <token>      Bearer token for this run (or set SSH_MCP_HTTP_TOKEN)
#       --no-build           Skip the automatic rebuild
#
# Environment:
#   SSH_MCP_PIDFILE   default /tmp/ssh-mcp-console.pid
#   SSH_MCP_LOG       default /tmp/ssh-mcp-console.log
#   NODE              node binary to use (default: node on PATH)
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

PORT="${SSH_MCP_PORT:-3000}"
HOST="${SSH_MCP_HOST:-127.0.0.1}"
CONFIG="${SSH_MCP_CONFIG:-$ROOT/servers.json}"
MCP_PATH="/mcp"
PIDFILE="${SSH_MCP_PIDFILE:-/tmp/ssh-mcp-console.pid}"
LOGFILE="${SSH_MCP_LOG:-/tmp/ssh-mcp-console.log}"
NODE="${NODE:-node}"
AUTO_BUILD=1

COMMAND="fg"
if [[ $# -gt 0 && "$1" != -* ]]; then
  COMMAND="$1"
  shift
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    -p|--port) PORT="${2:?missing port}"; shift 2 ;;
    -H|--host) HOST="${2:?missing host}"; shift 2 ;;
    -c|--config) CONFIG="${2:?missing config path}"; shift 2 ;;
    --mcp-path) MCP_PATH="${2:?missing mcp path}"; shift 2 ;;
    --token) export SSH_MCP_HTTP_TOKEN="${2:?missing token}"; shift 2 ;;
    --no-build) AUTO_BUILD=0; shift ;;
    -h|--help) sed -n '2,32p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1 (try --help)" >&2; exit 2 ;;
  esac
done

console_url() {
  local host="$HOST"
  [[ "$host" == "0.0.0.0" || "$host" == "::" ]] && host="127.0.0.1"
  [[ "$host" == *:* && "$host" != \[* ]] && host="[$host]"
  echo "http://${host}:${PORT}/"
}

health_url() {
  echo "$(console_url)api/health"
}

is_healthy() {
  curl -fsS --max-time 2 "$(health_url)" >/dev/null 2>&1
}

needs_build() {
  [[ ! -f "$ROOT/build/index.js" ]] && return 0
  [[ -n "$(find "$ROOT/src" -newer "$ROOT/build/index.js" -print -quit 2>/dev/null)" ]] && return 0
  [[ -d "$ROOT/web" && -n "$(find "$ROOT/web" -newer "$ROOT/build/web" -print -quit 2>/dev/null)" ]] && return 0
  return 1
}

do_build() {
  echo "==> building"
  (cd "$ROOT" && npm run --silent build)
}

ensure_build() {
  if [[ "$AUTO_BUILD" == "1" ]] && needs_build; then
    do_build
  fi
}

run_foreground() {
  ensure_build
  echo "==> console: $(console_url)"
  echo "==> MCP:     $(console_url)${MCP_PATH#/}"
  echo "==> config:  $CONFIG"
  exec "$NODE" "$ROOT/build/index.js" \
    --web \
    --http-host "$HOST" \
    --http-port "$PORT" \
    --http-path "$MCP_PATH" \
    --config-file "$CONFIG"
}

running_pid() {
  [[ -f "$PIDFILE" ]] || return 1
  local pid
  pid="$(cat "$PIDFILE" 2>/dev/null || true)"
  [[ -n "$pid" ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  # Guard against a recycled pid: only trust processes running our entrypoint.
  grep -q "build/index.js" "/proc/$pid/cmdline" 2>/dev/null || return 1
  echo "$pid"
}

wait_healthy() {
  for _ in $(seq 1 50); do
    if is_healthy; then
      return 0
    fi
    if ! kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
      return 1
    fi
    sleep 0.2
  done
  return 1
}

start_background() {
  if pid="$(running_pid)"; then
    echo "already running (pid $pid): $(console_url)"
    return 0
  fi
  if is_healthy; then
    echo "port $PORT is already serving a healthy instance: $(console_url)" >&2
    echo "stop it first, or pass --port to run a second instance" >&2
    return 1
  fi

  ensure_build
  echo "==> starting in background"
  nohup "$NODE" "$ROOT/build/index.js" \
    --web \
    --http-host "$HOST" \
    --http-port "$PORT" \
    --http-path "$MCP_PATH" \
    --config-file "$CONFIG" \
    >>"$LOGFILE" 2>&1 &
  local pid=$!
  echo "$pid" >"$PIDFILE"

  if wait_healthy; then
    echo "==> running (pid $pid)"
    echo "==> console: $(console_url)"
    echo "==> logs:    $LOGFILE"
  else
    echo "==> failed to become healthy; last log lines:" >&2
    tail -n 20 "$LOGFILE" >&2 || true
    stop_background
    return 1
  fi
}

stop_background() {
  if ! pid="$(running_pid)"; then
    echo "not running (no live pid in $PIDFILE)"
    rm -f "$PIDFILE"
    return 0
  fi
  echo "==> stopping pid $pid"
  kill -TERM "$pid" 2>/dev/null || true
  for _ in $(seq 1 25); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.2
  done
  if kill -0 "$pid" 2>/dev/null; then
    echo "==> did not exit in time, sending SIGKILL" >&2
    kill -KILL "$pid" 2>/dev/null || true
  fi
  rm -f "$PIDFILE"
}

show_status() {
  if pid="$(running_pid)"; then
    if is_healthy; then
      echo "running (pid $pid), healthy: $(console_url)"
    else
      echo "running (pid $pid), but health check failed: $(health_url)"
    fi
  else
    echo "not running (pid file: $PIDFILE)"
    if is_healthy; then
      echo "note: something else is serving $(console_url) - probably the systemd unit"
      echo "      systemctl --user status ssh-mcp-console"
    fi
  fi
}

case "$COMMAND" in
  fg|run) run_foreground ;;
  start|up) start_background ;;
  stop|down) stop_background ;;
  restart) stop_background; start_background ;;
  status) show_status ;;
  logs) tail -n 50 -f "$LOGFILE" ;;
  build) do_build ;;
  url) console_url ;;
  *) echo "unknown command: $COMMAND (try --help)" >&2; exit 2 ;;
esac
