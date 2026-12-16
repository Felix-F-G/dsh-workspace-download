#!/bin/sh
# 隔离 QA 实例：DSH_HOME 指向工作区之外的 QA 根（默认 /tmp/dsh-wd-qa），
# 端口 46050，绝不动真实 profile。
#
# 为什么不在仓库里：QA 夹具含 20001 个文件与数 GiB 稀疏文件，放在仓库里会让
# 「下载整个工作区」这类真实请求撞上上限。QA_DIR 可用环境变量覆盖。
# 用法: ./scripts/qa-boot.sh start|stop|status|url|token
#
# 单实例保证（并发安全）：
# - 所有子命令共享 .qa/qa-boot.lock，避免两个 start/stop 交错。
# - start 发现端口已被占用：自己的 PID 还活着才复用；否则报错并打印占用方，
#   绝不静默复用或改写 PID 文件。
# - stop 只在 PID 文件指向的进程确实存在、且命令行确实是 dsh 时才 kill，
#   避免误杀别人的实例。
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
QA_DIR=${QA_DIR:-${TMPDIR:-/tmp}/dsh-wd-qa}
export QA_DIR
export DSH_HOME="$QA_DIR/home"
PORT=${QA_PORT:-46050}
PIDFILE="$QA_DIR/dsh.pid"
LOGFILE="$QA_DIR/dsh.log"
URLFILE="$QA_DIR/dsh.url"
# Keyed by port, like the e2e lock: different QA_DIR values still share one listener.
BOOTLOCK="${TMPDIR:-/tmp}/dsh-wd-qa-port-$PORT.boot.lock"

mkdir -p "$QA_DIR"

# 串行化本脚本的读取-判断-写入序列；fd 9 随进程退出自动释放。
exec 9>"$BOOTLOCK"
if command -v flock >/dev/null 2>&1; then
  if ! flock -n 9; then
    # start 等一会儿（并发 start 通常很快结束）；其它动作直接失败。
    if [ "${1:-status}" = "start" ]; then
      flock -w 30 9 || { echo "qa-boot: another qa-boot start/stop holds the lock" >&2; exit 1; }
    else
      flock -w 10 9 || { echo "qa-boot: another qa-boot start/stop holds the lock" >&2; exit 1; }
    fi
  fi
fi

# PID 文件里的进程还活着吗（存在性）。
pid_running() {
  [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null
}

# PID 文件里的进程是 dsh 吗（防误杀）。
pid_is_dsh() {
  [ -f "$PIDFILE" ] || return 1
  pid=$(cat "$PIDFILE" 2>/dev/null) || return 1
  [ -n "$pid" ] || return 1
  if [ -r "/proc/$pid/cmdline" ]; then
    if tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | grep -q 'dsh'; then return 0; fi
    return 1
  fi
  # 没有 /proc：至少要求进程存在。
  kill -0 "$pid" 2>/dev/null
}

# 端口是否已被监听（0 = 已占用）。
port_in_use() {
  curl -sS -o /dev/null --max-time 2 "http://127.0.0.1:$PORT/" >/dev/null 2>&1 && return 0
  return 1
}

# 打印占用端口的进程（尽力而为；拿不到就说明拿不到）。
print_port_owner() {
  owner=""
  if command -v ss >/dev/null 2>&1; then
    owner=$(ss -ltnp 2>/dev/null | grep ":$PORT " | head -1)
    case "$owner" in
      *pid=*) ;;
      *) owner="" ;;
    esac
  fi
  if [ -z "$owner" ] && command -v lsof >/dev/null 2>&1; then
    owner=$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | tail -n +2 | head -1)
  fi
  if [ -z "$owner" ]; then
    for cmdline in /proc/[0-9]*/cmdline; do
      pid_dir=${cmdline%/cmdline}
      if tr '\0' ' ' <"$cmdline" 2>/dev/null | grep -q "dsh web" && tr '\0' ' ' <"$cmdline" 2>/dev/null | grep -q -- "--port $PORT"; then
        owner="pid ${pid_dir#/proc/}: $(tr '\0' ' ' <"$cmdline" 2>/dev/null)"
        break
      fi
    done
  fi
  if [ -n "$owner" ]; then
    echo "  port owner: $owner" >&2
  else
    echo "  port owner: unknown (no pid-bearing ss/lsof and no matching /proc cmdline); run: ss -ltnp | grep :$PORT" >&2
  fi
}

# 服务真正可用才算就绪：带 token 请求根路径必须拿到 303（会 set-cookie）。
# 连接被拒绝/被重置/超时都算「还没好」，继续等。
ready_probe() {
  probe_url=$1
  probe_code=$(curl -sS -o /dev/null --max-time 3 -w '%{http_code}' "$probe_url" 2>/dev/null) || return 1
  [ "${probe_code:-000}" = "303" ]
}

case "${1:-status}" in
  start)
    if pid_running; then
      if port_in_use; then
        echo "already running (pid $(cat "$PIDFILE"))"
        cat "$URLFILE" 2>/dev/null || true
        exit 0
      fi
      echo "qa-boot: stale PID file (pid $(cat "$PIDFILE") alive but port $PORT not serving); refusing to reuse it" >&2
      print_port_owner
      exit 1
    fi
    if port_in_use; then
      echo "qa-boot: port $PORT is already in use by another instance; not starting (refusing to reuse or kill it)" >&2
      print_port_owner
      exit 1
    fi
    : > "$LOGFILE"
    # 9>&-: the long-lived daemon must not inherit the boot lock fd.
    ( cd "$ROOT" && exec dsh web --port "$PORT" --no-open ) 9>&- >>"$LOGFILE" 2>&1 &
    echo $! > "$PIDFILE"
    # Readiness is *probed*, not inferred from the log: the printed URL line can
    # appear while the listener or the token handler still refuses connections, and
    # a caller that trusted the line saw `curl: (56) Recv failure` right after boot.
    # The log line only supplies the token URL; serving is proven by the probe.
    URL_LINE=''
    i=0
    while [ "$i" -lt 240 ]; do
      if ! pid_running; then
        echo "boot failed; last log lines:" >&2
        tail -20 "$LOGFILE" >&2
        rm -f "$PIDFILE" "$URLFILE"
        exit 1
      fi
      if [ -z "$URL_LINE" ] && grep -q 'dsh web: http://127.0.0.1' "$LOGFILE" 2>/dev/null; then
        URL_LINE=$(grep 'dsh web: http://127.0.0.1' "$LOGFILE" | head -1 | sed 's/^dsh web: //')
      fi
      if [ -n "$URL_LINE" ] && ready_probe "$URL_LINE"; then
        printf '%s\n' "$URL_LINE" > "$URLFILE"
        echo "started: $URL_LINE"
        exit 0
      fi
      sleep 0.25
      i=$((i + 1))
    done
    if ! pid_running; then
      echo "boot failed; last log lines:" >&2
      tail -20 "$LOGFILE" >&2
      rm -f "$PIDFILE" "$URLFILE"
      exit 1
    fi
    echo "boot timed out: the launch URL never answered 303 within 60s; killing pid $(cat "$PIDFILE")" >&2
    tail -20 "$LOGFILE" >&2
    kill "$(cat "$PIDFILE")" 2>/dev/null || true
    rm -f "$PIDFILE" "$URLFILE"
    exit 1
    ;;
  stop)
    if pid_running; then
      if pid_is_dsh; then
        kill "$(cat "$PIDFILE")" 2>/dev/null || true
        i=0
        while pid_running && [ "$i" -lt 40 ]; do sleep 0.25; i=$((i + 1)); done
        pid_running && kill -9 "$(cat "$PIDFILE")" 2>/dev/null || true
      else
        echo "qa-boot: pid $(cat "$PIDFILE") is not a dsh process; not killing it" >&2
      fi
    fi
    rm -f "$PIDFILE" "$URLFILE"
    echo stopped
    ;;
  status)
    if pid_running; then
      echo "running (pid $(cat "$PIDFILE"))"
      cat "$URLFILE" 2>/dev/null || true
    elif port_in_use; then
      echo "not managed by qa-boot, but port $PORT is serving another instance"
      print_port_owner
    else
      echo "not running"
    fi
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
