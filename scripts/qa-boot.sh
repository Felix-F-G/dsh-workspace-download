#!/bin/sh
# 隔离 QA 实例：DSH_HOME 指向仓库内 .qa/home，端口 46050，绝不动真实 profile。
# 用法: ./scripts/qa-boot.sh start|stop|status|url|token
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
export DSH_HOME="$ROOT/.qa/home"
PORT=${QA_PORT:-46050}
PIDFILE="$ROOT/.qa/dsh.pid"
LOGFILE="$ROOT/.qa/dsh.log"
URLFILE="$ROOT/.qa/dsh.url"

running() {
  [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null
}

case "${1:-status}" in
  start)
    if running; then
      echo "already running (pid $(cat "$PIDFILE"))"
      cat "$URLFILE" 2>/dev/null || true
      exit 0
    fi
    mkdir -p "$ROOT/.qa"
    : > "$LOGFILE"
    ( cd "$ROOT" && exec dsh web --port "$PORT" --no-open ) >>"$LOGFILE" 2>&1 &
    echo $! > "$PIDFILE"
    i=0
    while [ "$i" -lt 120 ]; do
      if grep -q 'dsh web: http://127.0.0.1' "$LOGFILE" 2>/dev/null; then
        break
      fi
      sleep 0.5
      i=$((i + 1))
    done
    if ! running; then
      echo "boot failed; last log lines:" >&2
      tail -20 "$LOGFILE" >&2
      exit 1
    fi
    grep 'dsh web: http://127.0.0.1' "$LOGFILE" | head -1 | sed 's/^dsh web: //' > "$URLFILE"
    echo "started: $(cat "$URLFILE")"
    ;;
  stop)
    if running; then
      kill "$(cat "$PIDFILE")" 2>/dev/null || true
      i=0
      while running && [ "$i" -lt 40 ]; do sleep 0.25; i=$((i + 1)); done
      running && kill -9 "$(cat "$PIDFILE")" 2>/dev/null || true
    fi
    rm -f "$PIDFILE" "$URLFILE"
    echo stopped
    ;;
  status)
    if running; then echo "running (pid $(cat "$PIDFILE"))"; cat "$URLFILE" 2>/dev/null || true
    else echo "not running"; fi
    ;;
  url)
    cat "$URLFILE"
    ;;
  token)
    sed 's/.*token=//' "$URLFILE"
    ;;
  *)
    echo "usage: $0 start|stop|status|url|token" >&2
    exit 2
    ;;
esac
