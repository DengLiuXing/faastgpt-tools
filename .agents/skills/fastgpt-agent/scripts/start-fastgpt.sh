#!/usr/bin/env bash
# FastGPT 一键启动（WSL: FedoraLinux-44）
#
#   ./start-fastgpt.sh            前台启动，Ctrl-C 停止
#   ./start-fastgpt.sh --bg       后台启动，日志写 $REPO/local/logs/dev.log
#   ./start-fastgpt.sh --stop     停止
#   ./start-fastgpt.sh --check    只体检，不启动
#
# 之所以一条 pnpm dev 不够：依赖容器、模型、沙箱 provider、沙箱镜像 四样都要单独到位，
# 其中后三样缺了不报错，只在对话时才暴露。
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
FASTGPT_HINT=${FASTGPT_REPO:-$SCRIPT_DIR}

# 逐级向上查找 FastGPT 仓库根：兼容直接指向 FastGPT 仓库，以及工具仓库下的 fastgpt/ 子目录
find_fastgpt_repo() {
  local candidate=$1
  while :; do
    if [ -d "$candidate/projects/app" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
    if [ -d "$candidate/fastgpt/projects/app" ]; then
      printf '%s\n' "$candidate/fastgpt"
      return 0
    fi
    [ "$candidate" = "/" ] && return 1
    candidate=$(dirname -- "$candidate")
  done
}

if ! REPO=$(find_fastgpt_repo "$FASTGPT_HINT"); then
  printf '\033[31m找不到 FastGPT 仓库根目录（期望 %s/projects/app 或 %s/fastgpt/projects/app）\033[0m\n' "$FASTGPT_HINT" "$FASTGPT_HINT"
  exit 1
fi
APP="$REPO/projects/app"
PORT=${FASTGPT_PORT:-3000}
SANDBOX_IMAGE=${SANDBOX_IMAGE:-ghcr.io/labring/fastgpt-agent-sandbox:v0.3.1}
LOG_DIR="$REPO/local/logs"
PID_FILE="$REPO/local/dev.pid"

MONGO_USER=${MONGO_USER:-myusername}
MONGO_PASS=${MONGO_PASS:-mypassword}
# 默认口令与 fg.mjs 的 FG_PASS 保持一致（本机 root）；可用 FASTGPT_ROOT_PASSWORD 覆盖，置空跳过登录校验。
ROOT_PASS=${FASTGPT_ROOT_PASSWORD:-FastGPT_dlx}

# 必须 Up 的容器；fastgpt-code-sandbox 已知会 Restarting，不列进来
REQUIRED_CONTAINERS="fastgpt-mongo fastgpt-pg fastgpt-redis fastgpt-rustfs fastgpt-plugin fastgpt-opensandbox-server fastgpt-agent-sandbox-proxy"

red()  { printf '\033[31m%s\033[0m\n' "$*"; }
grn()  { printf '\033[32m%s\033[0m\n' "$*"; }
yel()  { printf '\033[33m%s\033[0m\n' "$*"; }

mongo() { docker exec fastgpt-mongo mongosh --quiet \
  -u "$MONGO_USER" -p "$MONGO_PASS" --authenticationDatabase admin fastgpt --eval "$1"; }

# ---------- 体检 ----------
check() {
  local fail=0

  echo "== 依赖容器 =="
  for c in $REQUIRED_CONTAINERS; do
    local st
    st=$(docker ps --format '{{.Names}}|{{.Status}}' | grep "^$c|" | cut -d'|' -f2)
    if [ -z "$st" ]; then
      red "  ✗ $c 未运行"; fail=1
    elif [[ "$st" == Up* ]]; then
      grn "  ✓ $c ($st)"
    else
      red "  ✗ $c ($st)"; fail=1
    fi
  done

  echo "== 模型 =="
  local n d
  n=$(mongo 'db.ai_models.countDocuments({scope:"system",isActive:true})' 2>/dev/null | tail -1)
  if [ "${n:-0}" -ge 2 ] 2>/dev/null; then
    grn "  ✓ ai_models 启用 $n 条"
    d=$(mongo 'const x=db.ai_default_models.findOne({scope:"system"}); print(x&&x.defaultModelIds&&x.defaultModelIds.llm?"ok":"missing")' 2>/dev/null | tail -1)
    if [ "$d" = ok ]; then grn "  ✓ 默认槽位 llm/embedding 已配"
    else red "  ✗ ai_default_models 缺 llm 槽位"; fail=1; fi
  else
    red "  ✗ ai_models 启用数=$n（需 ≥2：llm + embedding）"; fail=1
  fi

  echo "== 沙箱配置（projects/app/.env.local）=="
  local prov img
  prov=$(grep -m1 '^AGENT_SANDBOX_PROVIDER=' "$APP/.env.local" 2>/dev/null | cut -d= -f2-)
  if [ -n "$prov" ]; then
    grn "  ✓ AGENT_SANDBOX_PROVIDER=$prov"
  else
    red "  ✗ AGENT_SANDBOX_PROVIDER 为空 —— skills/虚拟机会被静默丢弃"; fail=1
  fi
  img=$(grep -m1 '^AGENT_SANDBOX_OPENSANDBOX_IMAGE=' "$APP/.env.local" 2>/dev/null | cut -d= -f2-)
  if [ -n "$img" ] && [ "$img" != "$SANDBOX_IMAGE" ]; then
    yel "  ! .env.local 里的镜像 $img 与脚本期望的 $SANDBOX_IMAGE 不一致"
  fi

  echo "== 沙箱镜像 =="
  if docker image inspect "$SANDBOX_IMAGE" >/dev/null 2>&1; then
    grn "  ✓ $SANDBOX_IMAGE"
  else
    yel "  ! 缺 $SANDBOX_IMAGE —— 沙箱会卡 120s 超时。拉取: docker pull $SANDBOX_IMAGE"
  fi

  echo "== 端口 $PORT =="
  if ss -tln 2>/dev/null | grep -q ":$PORT "; then
    yel "  ! 已被占用（--stop 可清理，或直接重跑本脚本会自动杀）"
  else
    grn "  ✓ 空闲"
  fi

  return $fail
}

# ---------- 停掉占用端口的旧 dev server ----------
free_port() {
  local pids p
  # pidfile 里的 pnpm 父进程 + 真正监听端口的 next dev 子进程，两个都要杀
  pids=$( { cat "$PID_FILE" 2>/dev/null; \
            ss -tlnp 2>/dev/null | grep ":$PORT " | grep -oP 'pid=\K[0-9]+'; } | sort -u)
  for p in $pids; do
    [ -n "$p" ] || continue
    kill "$p" 2>/dev/null && yel "停止旧 dev server (pid $p)"
  done
  [ -n "$pids" ] && sleep 3
  rm -f "$PID_FILE"
}

# ---------- 登录后校验沙箱开关（2026-12-19 接口对齐 fg.mjs：session/preLogin → session/loginByPassword → header token） ----------
verify_sandbox() {
  [ -z "$ROOT_PASS" ] && return 0
  local token code psw shown
  code=$(curl -s -m 10 -H 'fastgpt-web-request: 1' -H 'x-fastgpt-session-transport: header' \
    "http://127.0.0.1:$PORT/api/support/user/account/session/preLogin?username=root" \
    | python3 -c 'import sys,json;print(json.load(sys.stdin)["data"]["code"])' 2>/dev/null)
  # 登录请求传单层 sha256；DB 里存的是双层
  psw=$(python3 -c "import hashlib;print(hashlib.sha256('$ROOT_PASS'.encode()).hexdigest())")
  token=$(curl -s -m 10 -X POST "http://127.0.0.1:$PORT/api/support/user/account/session/loginByPassword" \
    -H 'Content-Type: application/json' -H 'fastgpt-web-request: 1' -H 'x-fastgpt-session-transport: header' \
    -d "{\"username\":\"root\",\"password\":\"$psw\",\"code\":\"$code\",\"language\":\"zh-CN\"}" \
    | python3 -c 'import sys,json;print(json.load(sys.stdin)["data"]["token"])' 2>/dev/null)
  shown=$(curl -s -m 10 -H 'fastgpt-web-request: 1' -H 'x-fastgpt-session-transport: header' -H "token: $token" \
    "http://127.0.0.1:$PORT/api/common/system/getInitData" \
    | python3 -c 'import sys,json;print(json.load(sys.stdin)["data"]["feConfigs"].get("show_agent_sandbox"))' 2>/dev/null)
  if [ "$shown" = True ]; then grn "  ✓ show_agent_sandbox = True（Agent V2 虚拟机可用）"
  else red "  ✗ show_agent_sandbox = ${shown:-<读不到>}（沙箱未生效，检查 projects/app/.env.local 的 AGENT_SANDBOX_PROVIDER）"; fi
}

# ---------- 启动 ----------
do_start() {
  local bg=$1
  cd "$APP" || { red "找不到 $APP"; exit 1; }
  free_port
  mkdir -p "$LOG_DIR"

  # 沙箱配置已写进 projects/app/.env.local，这里不再注入环境变量。
  # 如需临时覆盖，启动前自行 export 同名变量即可（Next 会优先用已存在的进程环境）。

  if [ "$bg" = 1 ]; then
    # setsid 让进程脱离当前进程组：否则调用方 shell 退出时会把整棵树一起杀掉
    setsid nohup pnpm dev >"$LOG_DIR/dev.log" 2>&1 < /dev/null &
    echo $! >"$PID_FILE"
    disown 2>/dev/null || true
    yel "后台启动 pid $(cat "$PID_FILE")，日志 $LOG_DIR/dev.log"
  else
    yel "前台启动（Ctrl-C 停止）"
    pnpm dev &
    echo $! >"$PID_FILE"
    trap 'kill $(cat "$PID_FILE" 2>/dev/null) 2>/dev/null; rm -f "$PID_FILE"; exit 0' INT TERM
  fi

  # 等 200（next dev + build:workers 约需 15-60s）
  local i
  for i in $(seq 1 90); do
    if curl -s -m 2 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/" 2>/dev/null | grep -q 200; then
      grn "服务就绪 http://127.0.0.1:$PORT"
      verify_sandbox
      return 0
    fi
    sleep 2
  done
  red "90 次探测仍未就绪，查看日志: ${LOG_DIR}/dev.log"
  return 1
}

case "${1:---fg}" in
  --check) check ;;
  --stop)  free_port; grn "已停止" ;;
  --bg)    check >/dev/null 2>&1; do_start 1 ;;
  --fg|*)  check || red "体检有失败项，仍尝试启动…"; do_start 0 ;;
esac
