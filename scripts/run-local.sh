#!/usr/bin/env bash
# 一键本地启动双屏沟通工作台（使用容器预装 Python 3.12，仅标准库）。
set -euo pipefail
cd "$(dirname "$0")/.."

PY="${PYTHON_BIN:-}"
if [ -z "$PY" ]; then
  if [ -x /opt/python-3.12/bin/python3 ]; then
    PY=/opt/python-3.12/bin/python3
  else
    PY=python3
  fi
fi

HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-8080}"

echo "启动双屏沟通工作台: http://${HOST}:${PORT}/"
echo "  表达者屏: http://${HOST}:${PORT}/"
echo "  搭档屏:   http://${HOST}:${PORT}/?role=$(python3 -c 'import urllib.parse;print(urllib.parse.quote("搭档"))')"
exec "$PY" lab.py dist --host "$HOST" --port "$PORT" "$@"
