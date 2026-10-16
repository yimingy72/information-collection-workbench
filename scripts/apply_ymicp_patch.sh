#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
COMPOSE=(docker compose -p asset-workbench)

if docker inspect ymicp >/dev/null 2>&1 \
   && docker exec ymicp python -c 'import os; raise SystemExit(0 if os.getenv("DATABASE_URL") else 1)' >/dev/null 2>&1; then
  docker cp "$PROJECT_DIR/scripts/ymicp_jsl.py" ymicp:/icp_Api/ymicp_jsl.py
  docker cp "$PROJECT_DIR/scripts/ymicp_patched.py" ymicp:/icp_Api/ymicp.py
  docker cp "$PROJECT_DIR/scripts/query_routes_patched.py" ymicp:/icp_Api/routes/query_routes.py
  docker cp "$PROJECT_DIR/scripts/batch_routes_patched.py" ymicp:/icp_Api/routes/batch_routes.py
  docker cp "$PROJECT_DIR/backend/app/icp_budget.py" ymicp:/icp_Api/icp_budget.py
  docker cp "$PROJECT_DIR/scripts/ymicp_icp_budget.py" ymicp:/icp_Api/ymicp_icp_budget.py
  docker exec ymicp python -m pip install --quiet quickjs aiohttp-socks==0.11.0 asyncpg==0.30.0
  docker exec ymicp sed -i 's/retry_times: 10/retry_times: 3/' /icp_Api/config.yml
  docker restart ymicp
  echo "ymicp patched and restarted"
else
  echo "YMICP 未运行或缺少数据库配置，正在通过 Compose 重建已打补丁的服务。"
  "${COMPOSE[@]}" up -d --build --force-recreate ymicp
fi
