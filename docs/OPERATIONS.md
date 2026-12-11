# 运行与排障

> 最后更新：2026-10-16

## 阶段汇总口径排查

投资阶段以页计数，ICP 以企业计数；遇到“5 页失败、239 家失败、249 项不完整”时，不应将 249 当作企业数。进度只读聚合会排除同一来源/企业已由失败页表示的覆盖缺口，独立 total 不齐仍保留；界面按单位显示明细。子域的 3/3 是已处理根域数，每源执行表按根域 × 来源统计，7 complete、1 partial、19 failed 对应 20 次执行不完整，来源阶段应显示部分完成。警告可能重复描述这些失败，不能再相加；历史无明细只表示覆盖待核验，不改写历史状态。

本地回归使用 `python3 -m pytest backend/tests/test_scan_telemetry.py -q`，配置 `WORKBENCH_TEST_DATABASE_URL` 到隔离的本机 `*_test` PostgreSQL 后可执行唯一键、重试去重和来源汇总的数据库夹具，未配置会明确跳过数据库用例。前端执行 `cd frontend && npm test && npx tsc --noEmit -p tsconfig.json && npm run build`。这些验证不需要访问线上服务器、企业数据源、工信部或付费 API，也不需要部署；发布镜像的重建步骤仍见下节。

启动失败排查同时核对任务详情与 `/progress`：32ms 内因“没有通过天眼查大陆地域验证的代理”失败且没有工作、主体和结果记录时，四阶段应为 `not_started`，`producer_sealed=false`，不能显示四个完成勾；可用代理总数不代表天眼查能力已验证。界面会原样解释这一启动前提，需先检测相应入口；本统计修复不发检测请求、不改变路由。`fields=["invest"]` 不是仅投资，它仍执行 ICP，当前没有“不含 ICP”的字段选项。用 `python3 -m pytest backend/tests/test_pipeline_stage_states.py backend/tests/test_scan_telemetry.py -q` 可本地重放保存在 `backend/tests/fixtures/pipeline/` 的失败及部分完成 API 快照，并覆盖合法零结果、取消、排队和补查适用阶段；历史 run 状态和数据库均不改写。

## 本地重建

```bash
cd frontend
npm run build
cd ..
mkdir -p .frontend-dist-local
cp -R frontend/dist/. .frontend-dist-local/
docker build -f Dockerfile.local -t asset-workbench-api:latest .
# 裸进程 YMICP（默认）：更新 /opt/ymicp，不重建 YMICP 镜像
sudo scripts/install-ymicp.sh
docker compose -p asset-workbench -f docker-compose.yml -f docker-compose.local.yml \
  up -d --no-build --force-recreate api worker
# 或容器回滚：
# docker build -f Dockerfile.ymicp -t asset-workbench-ymicp:latest .
# docker compose -p asset-workbench -f docker-compose.yml -f docker-compose.local.yml \
#   -f docker-compose.container-icp.yml --profile container-icp \
#   up -d --no-build --force-recreate api worker ymicp
docker compose -p asset-workbench ps
curl http://127.0.0.1:8000/api/health
```

标准生产构建默认只运行 postgres、api、worker，YMICP 作为宿主 systemd 进程运行。

YMICP 会应用 `ymicp_jsl.py`、`ymicp_patched.py`、`query_routes_patched.py`、`batch_routes_patched.py`；依赖统一在 `requirements-ymicp.txt`（上游 requirements + quickjs / aiohttp-socks / asyncpg），裸进程和镜像构建共用。安装脚本和镜像构建都会把 `config.yml` 的 `retry_times` 从 10 调到 3。API、worker 和 YMICP 必须使用同一 `DATABASE_URL`，控制令牌 `ICP_PROXY_CONTROL_TOKEN` 也须一致。裸进程更新用安装脚本；容器回滚才需要重建 YMICP 镜像。

## 服务端授权清单：一次性运维配置与日常操作

原客户端提交 nodes / reference 的触发方式已删除。普通 API 的新同步写入口始终关闭；只允许受 Unix socket 文件权限保护的本地管理通道，未配置时默认关闭。运维先核验资产授权，将清单文件安装为管理进程 / root 所有，仅绑定明确获授权节点；JSON 格式见 README，来源标签不能代替授权记录。

一次性准备（由管理员执行，不是日常同步命令）：

- 为管理进程创建专用 0700 socket 目录，目录 owner 必须与管理进程 UID 相同；不要使用共享的 0755 或可写目录。
- 将授权 JSON 安装为私密文件（建议 0400），通过只读 bind mount 映射到进程。运行时强制检查 OS 的 ST_RDONLY 标志；只 chmod 文件而未只读挂载也不能启用同步。客户端无法替换文件路径、增加地址或改变固定探测目的地。
- 裸进程设置 `PROXY_INVENTORY_FILE` 与 `PROXY_INVENTORY_ADMIN_SOCKET` 后运行 `PYTHONPATH=backend python3 -m app.proxy_inventory_admin`；它只监听 Unix socket，不提供 TCP 模式。
- Compose 可叠加 `docker-compose.proxy-inventory-admin.yml` 并显式启用 profile。配置 `PROXY_INVENTORY_HOST_FILE`、`PROXY_INVENTORY_RUN_DIR` 与需要的管理 UID/GID；文件 / 目录必须预先存在，运行目录 0700 并由该 UID 所有，输入文件只读挂载。该服务没有 ports，不改变普通 api / worker 配置及来源、预算、采集逻辑。
- Compose 默认 UID/GID 为 root。若通过非 root SSH 账号访问 socket，运维须将管理 UID/GID 和目录 owner 配成该账号；不通过放宽 socket / 目录权限解决。进程退出会移除自己创建的 socket，异常中止后的旧 socket 仅在确认进程已停后由运维清理，不自动 unlink 活跃文件。

部署启用命令（在文件 / 目录准备好后）：

```bash
docker compose -p asset-workbench -f docker-compose.yml -f docker-compose.proxy-inventory-admin.yml --profile proxy-inventory-admin up -d proxy-inventory-admin
```

日常可直接复制的一条命令，仅新增运维清单内缺失的持久池节点：

```bash
docker compose -p asset-workbench -f docker-compose.yml -f docker-compose.proxy-inventory-admin.yml exec -T proxy-inventory-admin python -m app.proxy_inventory_cli --mode add
```

宿主机 / 仓库运行时的一条命令为 `python3 scripts/sync_proxy_inventory.py --mode add`。仅复查已有交集时改成 `--mode recheck`，自定义本地 socket 使用 `--socket /absolute/path/admin.sock`；不接受客户端清单或远程 API URL。命令完整成功退出 0，部分完成 / 服务或配置错误退出 1，参数错误退出 2。

浏览器管理：`ssh -N -L 127.0.0.1:18873:/run/asset-workbench/proxy-inventory-admin.sock admin@server` 后访问 `http://127.0.0.1:18873/#proxies`，SSH 账号必须有 socket 文件权限。浏览器不持有任何长期管理密钥，公网不开放明文管理端口；请求的 Host 必须为 literal loopback，Origin 必须与 Host 相同，跨站请求拒绝。不要把 SSH 本地转发绑定到 0.0.0.0。

按钮无需再填逐节点表单，仅触发服务端清单范围的新增 / 复查。空清单不出站、不读写数据库、也不写运行记录；清单外不增删，已有凭证与全部来源标签、冷却、租约和额度保持原样。403 表示未通过管理通道；503 表示清单未配置、非只读挂载或不可用。失败可能保留部分已保存结果，先刷新列表再重试，不清额度。

本地验证只用内存夹具、文档保留地址和本机 Chromium，不触及生产，不消耗 Hunter。fixture 在测试进程中模拟只读 mount 的 OS 标志；生产没有 bypass 环境变量或 API 字段。真实 Unix socket / 0700 目录 / 0600 socket 权限、TCP 伪造身份拒绝、清单外字段 / 目标拒绝、CSRF、空清单零数据库访问 / 零出站，以及按钮和 CLI 一致性均有测试：

```bash
PYTHONPATH=backend python3 -m pytest backend/tests/test_proxy_inventory.py -q
cd frontend && npm run build && npm test
cd ..
# 测试虚拟环境需有 playwright 包，使用本机 Chromium
python3 scripts/serve_proxy_inventory_fixture.py
# 另一个终端：18871 为 UDS 转发夹具，18872 为未授权普通 HTTP 夹具
python3 scripts/check_proxy_inventory_render.py --chromium /opt/google/chrome/chrome --output /tmp/proxy-inventory-secure-render
```

本次仅完成代码和本地夹具验收，不执行上述运维启用或任何生产部署。后端镜像仍按 Dockerfile.local 构建，无新数据库迁移。

## 裸进程部署 ymicp

YMICP 是 `/query/web`、`/internal/warmup` 的无状态 HTTP 适配器。代理不写在 YMICP 配置里：API / worker 每次请求通过 `X-Workbench-Proxy-Url` 传入代理，用 `X-Workbench-Proxy-Token` 校验共享令牌。改成裸进程不改变这条链路，也不会绕过 PostgreSQL 共享预算。

### 前置条件

- Ubuntu / Debian + systemd；Python **3.11+**（推荐 3.12）。补丁路由使用 `asyncio.timeout`，3.10 会在运行时报错。`python3 --version` 低于 3.11 时，用 `YMICP_PYTHON=/usr/bin/python3.12` 指定解释器。
- quickjs 通常有 manylinux wheel；没有匹配 wheel 时需要 `gcc` 和对应 Python 版本的开发头文件。安装脚本在 Debian / Ubuntu 上会自动安装 `gcc`、`python3-dev`、`pythonX.Y-dev` 和 `pythonX.Y-venv`。
- PostgreSQL 与 API / worker 同库，迁移 033～042 已应用；`DATABASE_URL`、`ICP_PROXY_CONTROL_TOKEN` 必须一致。
- `127.0.0.1:16181` 未被旧 YMICP 容器占用。

### 安装与启动

```bash
sudo scripts/install-ymicp.sh
# 默认 python3 低于 3.11 时：
sudo YMICP_PYTHON=/usr/bin/python3.12 scripts/install-ymicp.sh
# 只铺文件，不创建用户 / unit，不启动：
scripts/install-ymicp.sh --no-systemd --app-dir "$PWD/.tmp/ymicp" --venv-dir "$PWD/.tmp/ymicp-venv"
# 依赖没变时强制重装：
sudo YMICP_FORCE_DEPS=1 scripts/install-ymicp.sh
```

脚本可重复执行：更新 `/opt/ymicp` 下的上游和补丁文件，保留已有的 `config.yml` 与 `/etc/default/ymicp`，requirements 变更时才重装 venv 依赖，最后 `systemctl enable` 并重启服务。首次安装会生成 `/etc/default/ymicp`，该文件只有 root 和 `ymicp` 组可读。

目录布局严格对应 `Dockerfile.ymicp` 的 COPY 目标：

```text
/opt/ymicp/                         # third_party/ICP_Query/src/python/
/opt/ymicp/config.yml               # 保留 retry_times: 3
/opt/ymicp/templates/
/opt/ymicp/static/
/opt/ymicp/ymicp_jsl.py
/opt/ymicp/ymicp.py                 # scripts/ymicp_patched.py
/opt/ymicp/routes/query_routes.py   # scripts/query_routes_patched.py
/opt/ymicp/routes/batch_routes.py   # scripts/batch_routes_patched.py
/opt/ymicp/icp_budget.py            # backend/app/icp_budget.py
/opt/ymicp/ymicp_icp_budget.py
/opt/ymicp/venv/                    # 本机虚拟环境
```

入口与镜像一致，是 `python3 icpApi.py`，不是 `ymicp.py`：

```bash
/opt/ymicp/venv/bin/python -u /opt/ymicp/icpApi.py
```

`/opt/ymicp` 为 `root:ymicp 1775`：源码 root 所有、服务用户只读，但目录组可写，供上游 SQLite 在 CWD 创建 `icp_history.db` 及 journal；`config.yml` 和 `logs` 归 `ymicp`。上游 SQLite 历史与工作台的 PostgreSQL 是两套数据，不要混淆。

服务文件是 `scripts/ymicp.service`，安装到 `/etc/systemd/system/ymicp.service`；默认参数在 unit 的 `Environment=`，站点覆盖写在 `/etc/default/ymicp`，由 `EnvironmentFile=` 后读覆盖。常用操作：

```bash
systemctl status ymicp
sudo systemctl restart ymicp
sudo systemctl disable --now ymicp
journalctl -u ymicp -f
journalctl -u ymicp --since "10 min ago" --no-pager
```

YMICP 默认 `log.save_log: false`，日志走控制台并进入 journal；把 `config.log.save_log` 改成 true 后才会写 `/opt/ymicp/logs`。改 `config.yml` 后需要重启服务，安装脚本重跑不会覆盖它。

### 验证

```bash
curl -fsS http://127.0.0.1:16181/ | head
curl -sS -X POST http://127.0.0.1:16181/query/web \
  -H 'Content-Type: application/json' -d '{"search":""}'
# 预期 {"code":101,"msg":"参数错误,请指定search参数"}，不是 404
curl -sS -X POST http://127.0.0.1:16181/internal/warmup \
  -H 'Content-Type: application/json' -d '{}'
# 预期 {"code":101,"msg":"必须指定有效的 HTTP / SOCKS5 代理"}，不是 404
```

带合法代理和令牌但没有数据库时会返回结构化的 503“ICP 共享限流数据库未配置”，说明路由和补丁已加载。以上请求不会访问工信部；不要为了验证 API 去刷真实企业目标。确认进程状态、监听端口和启动耗时：

```bash
systemctl show ymicp -p ActiveState -p SubState -p ActiveEnterTimestamp
ss -ltnp | grep 16181
du -sh /opt/ymicp/venv
journalctl -u ymicp -o short-precise --no-pager | head -30
```

本机实测（Ubuntu 22.04 / x86_64 / Python 3.12.16）：全新 venv 约 **180 MB**，首次 `pip install` 约 20 秒；从启动进程到 `GET /` 返回 200 约 **0.6～0.7 秒**。数值随网络、磁盘和 Python 版本变化，不作为容量承诺。未连接真实工信部目标；验证只覆盖 HTTP 路由、补丁加载和结构化错误。

### 并发参数

先分清三层，避免把无效果的变量塞进错的服务：

1. **YMICP 进程**：没有 worker 数量或线程池参数，aiohttp 事件循环接收请求。可调的是数据库连接、令牌和请求硬超时。
2. **API / worker 调度**：决定一次批处理多少企业、预热多少入口；环境变量在进程启动时读取。
3. **PostgreSQL 共享预算**：真正的 ICP 上游闸门，按 `proxy:<节点UUID>` 跨任务、跨进程共享。

YMICP 侧（`/etc/default/ymicp`，改完 `systemctl restart ymicp`）：

| 参数 | 默认 | 作用 |
| --- | --- | --- |
| `DATABASE_URL` | 本机 workbench | 共享预算数据库；必须与 API / worker 一致 |
| `ICP_PROXY_CONTROL_TOKEN` | 本机示例值 | 内部令牌；必须与 API / worker 一致 |
| `YMICP_QUERY_HARD_TIMEOUT_SECONDS` | 43 | 单页请求硬超时；被后端 `ICP_PAGE_TIMEOUT_SECONDS`（默认 45）减 2 秒钳制 |
| `YMICP_WARMUP_HARD_TIMEOUT_SECONDS` | 40 | `/internal/warmup` 硬超时；应不高于后端预热超时 |
| `config.yml` `system.detail_concurrency` | 5 | 上游 APP / 小程序详情并发，最大 20；`/query/web` 单页不用它 |
| `config.yml` `system.port` | 16181 | 监听端口；改后同步 API / worker 的 `MIIT_API_URL` |
| `ymicp_icp_budget.py` asyncpg pool | min 1 / max 10 | 每 YMICP 进程的数据库连接池，当前硬编码 |

API / worker 侧（Compose `.env` 或它们的 systemd 环境；改完重建 / 重启 api、worker）：

| 参数 | 默认 | 作用 |
| --- | --- | --- |
| `ICP_PROXY_CONCURRENCY_PER_NODE` | 1（1～8） | 每个代理的本地会话车道数。YMICP 对同一出口只发一个页面租约，调大不增加上游并发；预算仍按出口 URL 计价（5 页 / 8 秒），不会变成 10 页 / 8 秒 |
| `ICP_PROXY_REQUEST_LIMIT` | 5（1～50） | 每入口本地连续请求上限；调大主要增加排队，PostgreSQL 仍按 5 页 / 8 秒放行 |
| `ICP_PROXY_REQUEST_GAP_SECONDS` | **1.0**（0.05～10） | 同入口本地最小间隔。2026-12-03 由 0.4 调到 1.0：100 家实测 0.4 秒出 139 次 429（3.3 家/分），1.0 秒 0 次 429（25 家/分），快 7.5 倍。调小更易触发 429 / 创宇盾 |
| `ICP_BATCH_PAUSE_SECONDS` | 8（0.5～120） | 打满本地上限后的冷却，也作为 WAF / 无明确 Retry-After 429 的默认冷却；调小恢复更快但更易撞 429 / WAF，调大更保守、吞吐下降 |
| `ICP_EGRESS_FAILURE_THRESHOLD` | 3（1～10） | 同一出口连续**连接级**失败多少次后标 `dead` 并停止选路。只有 TCP 连不上 / `ConnectError` / `ConnectTimeout` / `ProxyError` 计入；429（任意文案，含共享冷却）、403 / 5xx、创宇盾、页面超时、JSON 异常一律只降级为 `suspect`（仍可选，排到队尾），不判死 |
| `ICP_EGRESS_PROBE_FIRST_SECONDS` | 60（10～600） | `dead` 后首次恢复探测的等待秒数（选路需要恢复容量时触发）；之后按 60 / 120 / 240 … 指数退避到 `ICP_EGRESS_RECOVERY_SECONDS`，探测成功立即恢复 `healthy` |
| `ICP_EGRESS_RECOVERY_SECONDS` | 600（30～3600） | 恢复探测退避的上限；早就不再是首次探测的固定等待 |
| `ICP_EGRESS_SUCCESS_THRESHOLD` | 2（1～5） | 失败过（`suspect`）的出口需要连续成功几次才恢复 `healthy`；最后一次成功仍会把连续失败计数清零 |
| `ICP_EGRESS_FAILURE_DECAY_SECONDS` | **300**（30～3600） | 连续失败计数的衰减窗口。距上一次失败超过该值后，计数在读取时视为 0。70 个出口一轮跑几万页，偶发失败累积正常，不能跨轮次把下一轮第一次 429 算成第 3 次失败 |
| `ICP_PROBE_ENABLED` | true | 车道分配前是否做 TCP + 工信部首页存活探测；关闭后不探测、不隔离，但也不会因探测失败而降级 |
| `ICP_PROBE_CONNECT_TIMEOUT_SECONDS` | 3（1～15） | 探测第一步 TCP 连接超时 |
| `ICP_PROBE_HTTP_TIMEOUT_SECONDS` | 8（1～60） | 探测第二步 `GET https://beian.miit.gov.cn/` 超时；只接受 200 / 521；失败立即重试一次，两次都失败才算本次探测失败 |
| `ICP_CONCURRENCY` | 256（1～256） | 本地调度安全上限，实际随健康池宽度和 ICP_GLOBAL_MAX_INFLIGHT 收敛 |
| `ICP_LANE_ADAPTIVE` | true | 按可避免 TTL 过期比例自适应活跃车道数。开启时从 `ICP_CONCURRENCY`（与池内车道数取小）起步，只在明确 TTL 过期比例偏高时收缩；关闭即退回固定车道数，行为与旧版本完全一致 |
| `ICP_LANE_COLD_RATIO_HIGH` | 0.30（0.05～0.9） | 最近 `ICP_LANE_WINDOW` 页的可避免 TTL 过期比例高于该值就收缩车道（×0.8，向下取整，最少 1 条） |
| `ICP_LANE_COLD_RATIO_LOW` | 0.10（0.01～0.5） | 可避免 TTL 过期比例低于该值、且队列入排队 > 当前车道、最近没有空闲车道时扩张车道（×1.25，不超过上限）。两个阈值必须 `LOW < HIGH`，否则只会单边调整 |
| `ICP_LANE_ADJUST_INTERVAL_SECONDS` | 30（5～300） | 两次车道调整的最小间隔，防止抖动；未发生实际调整不会重置该计时 |
| `ICP_LANE_WINDOW` | 50（10～500） | 统计可避免 TTL 过期比例的滑动窗口页数；窗口未填满时不调整（避免少数冷启动就把池子压到 1 条） |
| `ICP_WARMUP_CONCURRENCY` | 8（1～32） | 并行预热的出口数；每条车道在预热回调或完成后才激活，避免与 `/query/web` 竞争同一页租约 |
| `ICP_WARMUP_TIMEOUT_SECONDS` | 45（5～300） | 单次预热的截止时间；超时或失败也会激活该车道，查询继续 |
| `ICP_PROBE_CONCURRENCY` | **20**（1～64） | 车道分配前存活探测的并发数，与预热预算完全分开。每个出口仍只探一次，失败仍按健康状态机降级。73 个出口：原 4 并发实测约 100 秒，20 并发预期约 20 秒探完，首条 ICP 查询不再被探测阻塞 |
| `ICP_COMPANY_RETRY_ROUNDS` | 1 | 主队列结束后是否开启自适应尾部收敛（0 关闭，>=1 开启直到尾部清空或触及熔断上限） |
| `ICP_CONVERGENCE_MAX_ROUNDS` / `ICP_CONVERGENCE_ZERO_PROGRESS_ROUNDS` / `ICP_CONVERGENCE_MAX_SECONDS` | 15 / 3 / 1800 | 自适应尾部收敛的最大轮次、连续零进展熔断轮数、总墙钟熔断秒数 |
| `ICP_ROUTE_WAIT_TIMEOUT_SECONDS` | 120（5～600） | `route_wait` 等待健康可用路由的独立超时，不计入单企业 80 秒活跃查询预算 |
| `WORKER_CONCURRENCY` | 2 | worker 任务协程数 |
| `WORKER_SHUTDOWN_TIMEOUT_SECONDS` | 30（1～600） | 收到 SIGTERM / SIGINT 后停止领取新任务，等在途任务结束的上限；超时后取消并释放租约。必须小于 compose 的 `stop_grace_period`（40 秒） |
| `WORKER_LOOP_MAX_FAILURES` / `WORKER_LOOP_RESTART_SECONDS` | 10 / 2 | 单个后台循环连续异常次数上限 / 重启退避基数（秒）；未到上限时只重启该循环，不退出进程 |
| `PROVIDER_REQUEST_CONCURRENCY` / `PROVIDER_PAGE_CONCURRENCY` | 80 / 12 | 企业数据源请求 / 分页并发，不是 ICP 预算 |
| `TIANYANCHA_MAX_PAGES` | 50（1～500） | 单次投资穿透的绝对分页上限；到顶按“结果不完整”报错，不静默截断 |
| `TIANYANCHA_INVEST_MAX_PER_MINUTE` / `TIANYANCHA_INVEST_BUDGET_PER_MINUTE` | 60 / 50 | 投资接口实测每 IP 每分钟 60 次；按 50 次预留余量，超预算主动等待 |
| `TIANYANCHA_INVEST_QUOTA_RETRIES` | 3（1～10） | 仅保留给旧显式配额信号 / 地域封禁分支；投资页的 302004、明确登录、401/403 走页级换出口与跨轮退避，不受该值截断 |
| 代理池大小 | 无固定值 | `manual_proxy_nodes` 中 `enabled` 且 `status <> 'dead'` 的行数；每个独立出口增加容量 |
| `PROXY_DISABLE_AFTER_FAILURES` | 5（1～20） | 手动代理连续检测失败达到该值才置 `dead` 并退出选路；1～4 次失败只置 `error`，仍参与选路但排到队尾。探测不修改 `enabled` |
| `PROXY_ALLOW_PRIVATE_ENDPOINTS` | false | 手动代理及运维授权清单默认拒绝环回、链路本地、云元数据与内网地址，防止配置入口变成 SSRF；仅有合法内网代理时才设为 true，并保持 API 不暴露公网 |
| `HUNTER_EGRESS_MODE` | proxy | Hunter 出口：默认 `proxy` 必须使用检测成功且标注 cn 的手动代理，缺少时拒绝请求；仅显式 `direct` 时由本机直连 `hunter.qianxin.com`，不读取代理池，要求本机公网出口在国内（国内机器建议 direct）。未设置不会静默直连 |

裸 `302004` 表示“未取得业务数据，具体原因未确认”，不能单凭业务码或接口名断言配额、登录或官方API权限。明确 `state/special=mustlogin` 或登录原文才称登录。搜索遇到这些响应结束本次调用，不进入自动重试、分页或换出口。投资页把它们当作本页在该出口被拒：先在 allocation lock 之前写暂停并冷却出口，再换下一个 verified 出口；整轮拒绝后按 60 秒起、翻倍到 600 秒退避重排。页面有硬截止：8 个有请求轮次或 30 分钟墙钟，先到先算，覆盖预算领取、allocation lock 等待和真实发送；截止后不再领取新票、不再发送新包。只有每个当前 tyc_ok 出口在本页最近 10 分钟内都至少两次拒绝才以“拒绝已证明”结束，否则上限到期以“重试预算耗尽、证据不完整”结束，并列出被 419 / 冷却 / 预算跳过而未询问的出口原因。`skipped` 字段为 scope / reason / http_status / delay_seconds / asked_before / sent / observed_at，reason 区分 not_asked、paid_but_not_sent、sent_without_denial、in_flight_before_deadline、egress_cooldown、investment_cooldown、budget_deferred；跨截止的在途拒绝单独写入 in_flight 并标 in_flight_before_deadline，不计入 evidence。原50/min规划、数据库预算和已存在冷却保持；429完整遵守Retry-After，不把拒绝改写成成功或额度耗尽。

`ICP_PROXY_REQUEST_LIMIT`、`ICP_PROXY_REQUEST_GAP_SECONDS`、`ICP_BATCH_PAUSE_SECONDS` 是 API / worker 进程内的 lane 节流，不是数据库预算。把间隔或冷却调得比默认更小会更快发请求，但 PostgreSQL 仍按每入口 5 页 / 8 秒和完成后 0.4 秒放行，所以通常不会真正提速，反而更快撞协议层 429 / 创宇盾；调大则更保守。共享预算本身（`backend/app/icp_budget.py` + 迁移 034～041）不是环境变量：每入口 5 页 / 8 秒、完成后至少 0.4 秒、单入口一个页面租约、全局在途默认随健康入口数扩容（最高 256，可配置更小上限）、租约 120 秒且每 20 秒续租，429 按 8 / 16 / 24 秒递增冷却。改这些会同时影响 API、worker、YMICP 和所有副本，属于业务/迁移变更，需单独评审。

出口健康是 API / worker 进程内的快速失败保护，和提速参数分开：同一出口（按 URL 去重，不是按 lane 槽位）**连续连接级失败** 3 次进入 `dead`，选路直接跳过；失败 1～2 次为 `suspect`，仍可选但排到队尾；成功一次即清零连续失败，连续成功 2 次恢复 `healthy`。**判死只看“这个出口根本连不上”**：TCP 连接失败 / `ConnectError` / `ConnectTimeout` / `ProxyError` 计入；HTTP 429（任意文案，包括“ICP 共享冷却中”）、HTTP 403 / 5xx、创宇盾 / WAF、页面超时、JSON / 字段异常全部只降级为 `suspect` 并立即换出口，不增加 `dead` 计数。2026-12 的真实事故就是这样整轮报废的：普通 429 不含“创宇盾”被判致命，9 分钟内 70 个出口全死，随后 2546 家企业连页都没请求就失败。连续失败还有 300 秒衰减（`ICP_EGRESS_FAILURE_DECAY_SECONDS`，30～3600）：距上一次失败超过该值后计数视为 0，上一轮留下的 `consecutive_failures=2` 不会让下一轮第一次失败就 dead。单次探测失败同样只是 `suspect`，探测内部会立即重试一次；只有两次都失败才记一次失败，且只有 TCP 段失败计入 `dead`，HTTP 层超时 / 非 200-521 不计。`dead` 后，选路需要恢复容量时首次探测在 60 秒（`ICP_EGRESS_PROBE_FIRST_SECONDS`），失败按 60 / 120 / 240 … 指数退避到 `ICP_EGRESS_RECOVERY_SECONDS`，探测成功立即恢复 `healthy` 并清零计数。状态只在本进程内、单次 run 的生命周期内有意义，进程重启或新 run 从 `healthy` 重新开始；同一出口的数据库预算和冷却仍跨任务 / 进程共享。

车道分配前会对每个出口做存活探测：先 TCP 连接 3 秒，通过后再 `GET https://beian.miit.gov.cn/` 8 秒，只接受 200 / 521；失败立即重试一次，两次都失败才算本次探测失败。探测同样领取页面租约、计入每入口 5 页 / 8 秒的共享预算，重试也各自领取预算，并发不超过 `ICP_PROBE_CONCURRENCY`（默认 20，范围 1～64；与预热用的 `ICP_WARMUP_CONCURRENCY` 分开，73 个出口原 4 并发实测约 100 秒，预期约 20 秒探完）；探测失败只把出口降级为 `suspect`，不中断任务，只有 TCP 段失败才累加 `dead` 计数，连续达到 `ICP_EGRESS_FAILURE_THRESHOLD` 才标 `dead`。页面请求失败（含超时、429、403/5xx、创宇盾）会立即解绑该公司的会话（轮换代次、换新 YMICP 会话键），下一次重试重新选一个 `healthy` 出口，不等 `_page_sessions` 的 180 秒 TTL；除连接级失败外的页面失败都不增加 `dead` 计数。

选路时若所有出口都不可路由（`dead`），`acquire` 不会立刻让排队企业各自失败：先由第一个等待者同步做一次**全量恢复探测**（每个出口一次 TCP + 首页，20 并发，70 个出口约 20 秒），探测出可用出口就直接继续本轮。**探活通过就是出口可达的最新证据，会把 `dead` 出口恢复为 `healthy`**；sweep 结束时再核对一次存活数，只有确实一个都不可路由才抛 `IcpEgressUnavailable`，错误信息写“连续失败达到阈值”（sweep 有通过项却因后续连接级失败没能留住时写“其中 M 个探活通过但没能留住”）。一次真实 429 只冷却，第二次真实 429 将对应入口在本轮隔离；共享通知不计次数，所有健康入口也必须等全局冷却结束；因此不会再出现“一次 429 永久废掉一个出口、sweep 刚探活又被下一次 429 废掉”的情况。同一结果在探测周期内复用，2547 家企业不会各探一遍；不会死循环或静默返回空。企业级重试不再重复消耗。恢复探测通过 `SharedIcpLimiter.run(proxy:节点UUID)` 执行，数据库不可用或入口冷却时只跳过探测、保留原健康状态，不影响采集。

本仓库没有 `ICP_PROXY_CONCURRENCY`。`ICP_GLOBAL_MAX_INFLIGHT=0` 在 PostgreSQL 中按已检测健康入口数动态计算全局容量（最高 256），正值设置更小共享上限；API、worker、YMICP 必须保持相同值。`ICP_CONCURRENCY` 默认 256，是本地任务调度安全上限，实际取池宽度与共享上限。每入口仍只持一页租约、5 次 / 8 秒、完成间隔至少 0.4 秒，不增加单入口额度。迁移 052 必须先由 API / worker 应用，再重启对应版本 YMICP。

ICP 自适应车道仅以 `avoidable_ttl_expiry_ratio` 缩容：最近 50 页中明确 TTL 过期的比例 >30% 才 ×0.8；<10%、有积压且持续饱和才 ×1.25，至少间隔 30 秒。initial 和 uses 是正常认证成本，未知慢页也不能当成 TTL；原始 `cold_ratio` 仅用于诊断。查看 `icp_lane_adjust` 与 `icp_lane_summary` 的两个独立比例，勿再因正常 34% 冷页压缩健康池。

重复真实业务 429 按入口统计：第一次只冷却，第二次在本轮隔离该入口；共享冷却通知不算真实 429，不隔离无辜入口。全局等待仍严格执行，恢复默认允许 6 次（`ICP_RATE_LIMIT_MAX_PAUSES`），恢复后才允许健康入口继续。不能重启或刷新认证清预算。慢 / 超时入口延后 60 秒；有完整结果仍保留，不把超时当作零备案。

生效方式：

- 改 `/etc/default/ymicp`：`sudo systemctl restart ymicp`，然后 `systemctl show ymicp -p ActiveEnterTimestamp` 和 journal 确认。
- 改 Compose `.env` 里的 `ICP_*` / `WORKER_*`：`docker compose -p asset-workbench up -d --force-recreate api worker`，环境变量只在进程启动时读取。
- 改 `/opt/ymicp/config.yml`：`sudo systemctl restart ymicp`；重跑安装脚本会保留该文件。
- 只改代码或补丁：重跑 `sudo scripts/install-ymicp.sh`；不需要重建 YMICP 镜像。

### Compose 集成与回滚

`docker-compose.yml` 中 `ymicp` 服务已加 `profiles: ["container-icp"]`，默认 `docker compose -p asset-workbench up -d` 只启动 postgres、api、worker，不启动 YMICP 容器。API / worker 默认通过 `host.docker.internal:16181` 访问宿主裸进程，compose 已为它们加 `host.docker.internal:host-gateway`。宿主机裸跑 API / worker 时用 `http://127.0.0.1:16181`（settings 默认值）。

回滚到容器：

```bash
sudo systemctl disable --now ymicp   # 先释放 16181
docker compose -p asset-workbench \
  -f docker-compose.yml -f docker-compose.container-icp.yml \
  --profile container-icp up -d --build
```

`docker-compose.container-icp.yml` 只把 api / worker 的 `MIIT_API_URL` 改回 `http://ymicp:16181`；如果 `.env` 里显式写了 `MIIT_API_URL`，要删除或改成同一地址。再切回裸进程：

```bash
docker compose -p asset-workbench stop ymicp
sudo systemctl enable --now ymicp
docker compose -p asset-workbench up -d --force-recreate api worker
```

### 重装与卸载

```bash
git pull --ff-only
sudo scripts/install-ymicp.sh
```

重跑会保留 `config.yml` 和 `/etc/default/ymicp`，按 `requirements-ymicp.txt` 的哈希决定是否重装依赖。卸载：

```bash
sudo systemctl disable --now ymicp
sudo rm -f /etc/systemd/system/ymicp.service /etc/default/ymicp
sudo rm -rf /opt/ymicp
sudo userdel ymicp 2>/dev/null || true
sudo systemctl daemon-reload
```

## 配置代理

在“基础配置 → 代理池配置”添加 `http://[用户:密码@]主机:端口`、`https://...` 或 `socks5://...` / `socks5h://...`。支持省略 HTTP 协议与 IPv6 主机。特殊字符请百分号编码，例如密码中的 `@` 用 `%40`。

批量导入支持每行一个 URL 的 TXT，或代理 URL 数组 / 含 proxies 数组的 JSON（支持 socks5 / proxy_url 等地址字段）。最多 1000 个，重复不改密码或状态，无效行单独报告；新增入口需检测。`only_healthy` 只删除明确 `400/404/502` 的新候选；共享冷却 `429`、入口冷却 `409`、限流服务 `503` 保留为 `configured`，响应 `deferred_cooldown` / `notice` 提示待复检，不会把冷却中的正常代理误删。PUT 编辑默认 `keep_password=true`，URL 未带新密码时保留原密码；URL 未带 username 且未显式 `clear_password=true` 时一并保留原 username，避免只改端口后形成 `:secret@host`。显式 `clear_password=true` 才清空；它与 URL 新密码同时提供按矛盾输入拒绝，`keep_password=false` 与 `clear_password=true` 可同时使用。表格勾选后可批量删除，删除不清空历史限流额度。检测通过代理访问备案官网，正常 521 Cookie 验证页属于连通；不测出口 IP，不跳过 TLS 校验。真实 429 只写共享冷却和提示，**不把入口判为 `error`，也不改 `enabled`**，保留配置供冷却后复测；共享冷却通知本身不延长全局冷却，只有新发生的上游 429 才推进冷却。

### 代理健康语义（迁移 046）

`enabled` 与 `status` 是两套独立状态：

- `enabled`：用户意图。只有手动启停、编辑、删除会改变它。任何检测（单个检测、检测全部、批量探测、入库检测、调度器探测）都不得修改它。
- `status`：健康。`configured`（新增 / 改过地址，待检测）、`testing`（检测中）、`ok`（最近一次检测成功）、`error`（连续失败 1～N-1 次，**仍参与选路**，排在 `ok` 之后）、`dead`（连续失败达到 `PROXY_DISABLE_AFTER_FAILURES`，不参与选路，但 `enabled` 保持用户设定）。

检测成功一次即 `ok` 并清零 `failure_count`。`dead` 时写入该入口 60 秒共享冷却，界面提示“最近一次 N 秒后可重试”；重新检测期间仍保持 `dead`、不参与选路，检测成功后才会复活。共享 429 / 入口冷却只更新 `last_error` 提示，不改 `status`、`failure_count` 或 `enabled`。选路条件是 `enabled = true AND status <> 'dead'`；冷却中的入口仍留在池里，由 ICP 调度器等待，不会把整池判空。

旧版本会因一次限流把入口写成 `enabled = false`（错误文本固定为“备案查询受限，入口已隔离；按 8 秒递增冷却后可验证”，来自 YMICP 的 429 处理）。迁移 046 只对同时匹配该文本、`failure_count <= 1` 且 `status='error'/'dead'` 的行做一次性修复：恢复 `enabled`，保留 `status='error'`（可再次选路），不会碰用户手动停用的其他行。修复是“撤销以前的自动写入”，不是新的自动修改；此后只有用户操作能改 `enabled`。旧 API 检测端点因超时等错误停用的行错误文本不同，不会被自动恢复，按下面的查询人工核对后手动启用：

```sql
SELECT id, host, port, failure_count, status, last_error
  FROM manual_proxy_nodes
 WHERE NOT enabled AND status = 'error' AND failure_count <= 1;
```

Docker 内 `localhost` / `127.0.0.1` 是当前容器。宿主机代理使用 `host.docker.internal`，并确认代理监听地址允许容器访问。不要向日志、Git 或排障 SQL 输出密码、Cookie 或 Key。

只读检查节点：

```sql
SELECT id, scheme, host, port, enabled, status, latency_ms,
       failure_count, last_error, last_tested_at
FROM manual_proxy_nodes
ORDER BY created_at;
```

修改地址或认证后需重新检测。停用 / 启用只改变 `enabled`，检测结果只改变 `status`；重新启用一个 `dead` 入口会清空隔离计数、回到 `configured`，检测成功后才会重新排到选路前部。

## Hunter 自动代理池

“基础配置 → 代理池配置”中的 Hunter 区通过 `repository.get_hunter_api_key()` 读取与子域名数据源共用的加密凭证，API 只回传已配置布尔值，不显示密钥片段。拉取需要至少一个检测通过的国内出口代理；没有代理时会明确报错，不会直连 Hunter。

只读检查：

```sql
SELECT id, url, source, status, latency_ms, success_count, fail_count,
       last_probe_at, last_ok_at, disabled_at, last_error
FROM proxy_pool_nodes
ORDER BY status, last_probe_at DESC NULLS LAST
LIMIT 100;

SELECT syntax, label, enabled, page_size, pages, running_at,
       last_run_at, last_hit_count, last_total, last_error
FROM hunter_proxy_queries ORDER BY created_at;

SELECT * FROM proxy_pool_settings WHERE id=1;
```

- 既有 API 触发单语法拉取时占用该语法租约，失败原因写回语法行的 `last_error`；当前页面已移除“立即拉取”按钮。自动来源任务每分钟检查到期来源，Hunter 默认每天刷新。不要同时运行旧版独立补池进程。
- `40204` 表示本次搜索权益积分不足；每日免费 500 不是 API 免费调用保证，也没有自动免费回退。2026-12-07 经指定国内出口做两次受控对照：049 SOCKS5 常用口与 043 电信，page_size=10 / is_web=3 / 无时间范围，均 code=200、各返回 10 条，consume_quota 均为“消耗权益积分：10”，权益余量依次 2990 / 2980；由此确认错误根因是账号 API 计费桶而非 049 的 OR 语法，未继续搜索诊断。
- 免费与权益余额可校准本地错误零值；在途预留和当日累计账本均保留。`HUNTER_DAILY_MAX_POINTS` 默认 500，可降低为 100 控制已充值账号花费；默认每语法仍 1 页 × 10 条。未知余额 / 预算不足停止，40204 不再写入假免费余额 0。
- Hunter 出口由 `HUNTER_EGRESS_MODE` 控制：默认 `proxy` 仍要求检测成功且标注 cn 的手动代理；本机公网出口已在国内的部署建议显式设置 `direct`，此时不依赖、也不读取任何手动代理，超时 / 连接池 / UA 与 proxy 模式一致。首次直连会记录“Hunter 直连出口模式”警告；若返回 403，按本机出口 / 配置排查，不要误判为 API Key 问题。
- 单条语法第一页 `total` 超过 5000 会被拒绝并写“语法过宽，疑似未过滤代理特征”，不会入库。HTTP 代理必须用 `protocol.banner="HTTP/1.1 200 Connection established"` 过滤；`protocol=="http"` 单独使用会匹配普通网站。
- 新采集节点先做协议预筛与通用可信 TLS 双目标检测，`active` 只表示当前通用健康，不自动授予 ICP / 天眼查。已准入的旧 ICP 节点继续使用共享预算下的备案官网检测；521 仅表示挑战页连通，429 遵守原共享冷却。
- 清理只删除 `disabled_at` 超过 `cleanup_days` 的 dead 节点，不清理 `icp_egress_budgets` 历史。
- 如果 Hunter 返回 403，检查出口是否在国内；显式使用 `HUNTER_EGRESS_MODE=direct` 时先检查本机公网出口，而不是 API Key。如果返回“没有可用代理”，先在手动代理区添加并检测一个国内出口，或确认这台机器的出口确实在国内后显式启用 direct。

请求 / 记账独立热修（迁移 053）：空输入、超过 5 个 OR 的输入在本地拒绝且不预留积分；40201 保留“语法最大支持5个或连接符”等脱敏原文，已知零扣费时释放本次预算占用。检查 `hunter_daily_budgets` 的 `reserved`（累计本地预留）、`spent`（含在途 / 未知结果的保守占用）、`confirmed_spent`（仅 053 后有明确消费字段的实际消耗）与 `in_flight`；历史预留不能当成已确认实际收费。未知消费不自动退款。HTTP 429 使用至少 60 秒或更长 Retry-After 的共享延后，当前调用不继续分页或重试。

跨午夜请求按预留返回的 UTC 日结算，不能用完成时日期；“原日预留账本不存在或在途不足”表示结算未完成，需核查原日行，不得冲抵次日记录。余额检查点带原日，跨日返回丢弃；下一次正常余额查询再校准新日。子域名与代理池的 HTTP / 业务 429 都写同 Key 共享冷却，子域名同时记录来源冷却并保留 RATE_LIMITED 原因，当前调用不再分页或重试。

天眼查企业搜索恢复原 V4 POST，与连接能力检测共用 `Version: TYC-Web`、原headers、payload和搜索schema解析；投资investListV2契约不变，没有新增付费API或账号接入。检测为固定无实体匹配关键词、pageSize=1、5秒超时的单请求，不重试、跳转或切换连接。HTTP405记录方法 / 端点错误；网络、错误JSON / schema和裸302004为能力未知，不计连接失败。合法 `data.companyList` 才能通过，HTTP200 / `data.token` 不算成功。419 / bannedLocation、明确登录 / 访问拒绝和429结束本次检查；429返回解析后的完整Retry-After，不得换入口绕过。

历史GET V4 405、V3错误或旧登录标签不再作为无限期全池锁。`tyc_checked_at` 记录每次尝试（包括未知），`tyc_ok` 仍只有真实成功才为true；后台每轮至多一个既有入口，失败结束本次检查，默认 6 小时基线加每入口最多 30 分钟确定性抖动后正常复检。429还须等待该入口更长Retry-After，API显式复检也不能提前发送；其它入口的独立正常状态不被该错误清除。成功复检自行清旧错误并恢复能力，不手改tyc_ok。迁移 057 为池节点增加 `tyc_checked_at`，429 冷却对持久池节点同样生效；部署由获授权的独立发布步骤用 `Dockerfile.local` 重建api / worker。

2026-12-07 Item72：旧cf6781c任务 `6d733712-7c43-4e1b-9a31-a94618d5b4a0`（中国烟草总公司、depth3、51%、不含分支、invest）在32ms启动防线失败，未发业务搜索；当时33个启用手动入口tyc_ok=false，旧GET405导致tick提前返回。11:02:55Z的单次V3主体探针为HTTP200/state=error/302004，只有token无companyList；当时代码叫“登录”，该名称并非上游原因证据。本轮12:20:55Z在同一既有入口独立执行**一次原POST V4主体搜索**：原pageSize20/body/headers，无重试或跳转，682ms返回HTTP200/state=ok/errorCode空，companyList实际22条，精确匹配中国烟草总公司ID17267669。只读获取配置，未改线上代码、数据库、能力标记或任务；仅能证明该次主体搜索成功。完整三层任务仍须审核部署后以原参数新建任务ID，旧失败任务和已有结果保留。

余额退款上限修复（迁移 054）：`balance_debt` 是低余额快照尚未覆盖的预留差额，不是实际收费。退款先抵消差额；按 `observe(20) → reserve(10) → checkpoint → observe(0/3/20) → settle(0)` 回放，可用余额应分别为 0 / 3 / 20，前两例不可再预留 10。其他在途、未知账单、原 UTC 日与日限继续保留；正常充值用新的有效余额快照校准，不手动清额度。旧版本丢失的精确负差额无法追溯，054 对旧零余额在途行先保守挂起退款额度，待新有效快照恢复；已结束的历史错误退款也需新快照校准，不推测历史余额。

升级前结束旧版本在途请求，再用 `Dockerfile.local` 重建 api / worker 并应用 053 / 054；compose bake 失败时直接 `docker build -f Dockerfile.local`。只新增账本字段，不清额度、历史或冷却；无前端变更。验收使用临时 `*_test` PostgreSQL 和 HTTP 样本，不访问生产接口或花费积分。

### 精选来源与两级检测（迁移 049）

Item73 配置来源补池（迁移 055）：先按原流程以 `Dockerfile.local` 重建 api / worker，应用迁移；保留数据库、Key、冷却和所有既有启停。迁移仅替换语法与标签都匹配旧默认 HTTP 常用口的记录，三个分片端口分别为 3128/8080/8081、8000/8888/80、443，全部至多 5 个 OR；继承分页和开关，自定义和已有分片不改。已知上游 40201 证据只确认 OR 上限，不能将本地校验当成新语句已线上验证。

没有 inventory 文件时，可显式启动 `docker compose -p asset-workbench exec -d api python -m app.proxy_sources_admin`，它复用既有 UDS 的 0700 目录 / 0600 socket / Host / Origin 门禁。已有管理 socket 正常运行则复用，不重复启动或删除活跃 socket。持久部署应由同一服务管理器监管该进程。然后一行执行：

```sh
docker compose -p asset-workbench exec -T api python -m app.proxy_sources_cli
```

CLI 不接收来源 URL、节点、Key 或启停覆盖；只触发已配置且启用来源，免费先行，等待最多 600 秒并输出最终 run 摘要。可用 `--timeout 1200` 或 `--socket /absolute/path/admin.sock`。超时只报告 run_id，不取消任务也不重复提交。`added` 新增、`duplicate` 复用、`rejected` 候选淘汰、`retired` 本次结束时清理 dead 行、`cooldown_skipped` 墓碑跳过；每源 `protocols` 给 HTTP/SOCKS 各阶段与 `icp_verified`、`icp_latency_total_ms`（成功均值为总和除成功数），`failure_reasons` 仅安全类别，不含上游正文和凭证。`reserved_points` 是本次累计预留，`confirmed_points` 是明确实际消费，`unknown_charge_requests>0` 时实际总消费未知，不能写成零。

正常免费刷新建议 1800 秒：通过既有 `PATCH /api/v1/proxy-sources/maximilianfeix` 只提交 `{"refresh_seconds":1800}`，保留原关闭状态；仅明确要求启用时另提交 `{"enabled":true}`。间隔支持 300–604800 秒，改动立即重算 next_due_at，保留失败退避；显式刷新也受至少 300 秒及已有 Retry-After / 失败退避限制。失败按间隔倍增至一天，上游更长 Retry-After 优先。304 复用正文不会反复探测健康节点；墓碑按 15 分钟 / 1 / 6 小时封顶恢复，独立成功节点按 `probe_interval_seconds` 复检。不要通过清缓存 / 墓碑、重复手动触发或增加出口绕过冷却。

自动 Hunter 必须显式配置 `HUNTER_SOURCE_DAILY_MAX_POINTS`（默认 0，建议初期 20，上限 500），API / worker 配置一致，并逐项确认 hunter 来源、所需查询启用及单页大小。共享账本仍受 `HUNTER_DAILY_MAX_POINTS` 和余额约束；此上限比较当天全部保守占用，不是额外 20 点，历史占用已超过 20 时当天自动采集会停止。不要重置预算，也不要迁移时开启所有付费查询。

首次上线小样：先运行免费源并读结果，再读已有 Hunter 余额与当前 UTC 日共享账本（不打印 Key），确认没有未知在途、余额明确且允许的最坏预留不超过剩余小样额度。只选 `HTTP CONNECT 精准 常用口 1/3`，确认 page_size=10、pages=1，单次通过正式服务执行；实际 / 未知消费按保守上限计，总上限 20 权益，效果差即停，不循环扩页。若当天既有占用已超过自动低预算，保持自动关闭，由协调者用正式 `fetch_query(query, daily_limit=当日现有spent+本次最多10点, background_probe=False)` 执行一次已授权人工小样（仍受共享总日限、余额、发送槽）；不临时改线上代码。未知余额 / 在途或预算不足则停止收费请求。只有上游余额差或明确消费字段是实际收费证据；记录 raw→候选→握手→TLS→通用→ICP 成功与 ICP 延迟。HTTP 失败或 ICP=0 就停止，不能把本地夹具产出当线上新增，不触发完整企业任务。

`GET /api/v1/proxy-sources` 查看高产公开聚合与 Hunter 两个固定渠道的配置、运行与产出；`PATCH /api/v1/proxy-sources/{id}` 修改 `enabled` / `refresh_seconds`。超时 ProxyScrape 与低效备用渠道已移除，历史任务保留。所有列表 HTTP 抓取也必须有已检测入口；没有引导入口时会明确失败，不能用直连补池。免费源使用镜像回退，`raw.githubusercontent` 在部分国内网络不可达：同一份清单按 jsDelivr → ghproxy → raw 顺序尝试，单地址只占共享 10 秒预算的均分；只有连接失败 / 超时或 404、410、5xx 才换下一个地址，403 / 429 / 跳转立即结束不换源，全部失败时错误里保留每个地址的结果，运行视图 `url_attempts` 记录本次每个地址的尝试。Hunter 仅用操作人确认的国内手动引导或已批准的 CN 业务入口，不能因为公开候选宣称 CN 就调用 Hunter。

`POST /api/v1/proxy-sources/{id}/refresh` 或 `/proxy-sources/refresh-all` 返回 202 与持久 `run_id`；worker 每分钟领取，API 重启不会丢队列。相同进行中请求复用已有任务，重叠不同来源任务返回 409 后等待现有任务结束再重试。`GET /api/v1/proxy-source-runs/{id}` 查看 fetched / unique / added / duplicate / cooldown_skipped / 两级检测计数、各来源错误和覆盖上限。源抓取失败不抹掉已保存的节点。顶层 `stats` 每轮按当前 `per_source` 重建，失败转成功不会残留上一轮错误 / 退避，200 转 304 会更新当前缓存状态；多源混合没有单一 HTTP 状态 / 延迟时以 `per_source` 为准。ETag / Last-Modified / SHA256 未变化时复用缓存正文中的候选，按健康 / 冷却状态去重和重新验证；独立到期复检仍会进行。

测通公开节点自动准入，无须人工二次批准。可用 `GET /api/v1/proxy-pool?capability=global_ok&protocol=socks4&region=overseas&limit=50&offset=0` 按服务器分页检查；`PATCH /api/v1/proxy-pool/{id}` 仅用于操作人额外变更准入。`sources[]` 包含全部来源，`counts` 是兼容的全池统计，`filtered_counts` 是当前筛选口径。SOCKS4 不支持 ICP / YMICP，不应添加到手动 ICP 引导区；准入 API 也不会增加业务能力。

测活健康与采集观察分开：再次看到 active / dead 不会清错误或清冷却；探测成功一次才清零失败计数并删除墓碑。墓碑按 endpoint 跨来源、跨进程保留，首次 15 分钟，再失败为 1 / 6 小时封顶；`cleanup_days` 控制 dead 行保留天数，源 / 节点清理都不清 ICP 历史或 Hunter ledger。已有节点单次超时不会删除或写长墓碑，先递增 `fail_count` 并在 15 分钟后复测；连续 3 次连接级硬失败才 `dead`。通用探测的 S1 / S2 并发从 `probe_concurrency` 收敛（上限 40 / 16），S1 默认 4 秒并可对瞬时连接错误重试 1 次，S2 默认 6 秒，单 IP 最多 2 并发。S2 的 TLS 失败应排查证书 / 主机名 / 真隧道，禁止关闭验证来提高存活率。海外目标失败会独立尝试 `beian.miit.gov.cn:443`，通过后仍按共享 ICP 预算检测；通用测活不会触发 ICP 冷却。

本地可复现验证（不发外网请求）：

```bash
python3 -m pytest backend/tests -q
# 可选：仅指向专用临时 PostgreSQL，测试会创建 / 删除随机 schema。
PROXY_SOURCES_TEST_DATABASE_URL=postgresql://localhost/proxy_test python3 -m pytest backend/tests/test_proxy_sources_postgres.py -q
python3 scripts/benchmark_proxy_sources.py --repeats 3 --time-scale 0.02
```

固定 1000 候选、950 死 / 50 活的同比例缩时模拟中，旧单级 20 并发中位 9.6668 秒，新 250 + 30 两级中位 0.1831 秒（52.8 倍），两者找到相同 50 个。它只验证本地发现调度与限时淘汰，不代表真实代理或 ICP 速度。

后端依赖增加 `httpx-socks>=0.10.0,<1`，必须用 `Dockerfile.local` 重建 API / worker；compose bake 不可用时先执行 `docker build -f Dockerfile.local -t asset-workbench-api:latest .` 再用现有 compose 启动。本次实施机未安装 Docker CLI，未进行镜像重建或部署；集成方须在具备 Docker 的部署机完成。

验证内置语法时只拉 1 页 10 条，不写数据库：

```bash
HUNTER_API_KEY=... HUNTER_PROXY=http://user:pass@host:port \
  python3 scripts/verify_hunter_syntaxes.py --json
```

## 速度与连接问题

普通业务 HTTP 请求按节点轮询，复用每入口最多 8 条连接、60 秒 keepalive；连接失败的入口短暂冷却 15 秒，并在池内尝试其余节点。每个来源仍共享原有请求预算，429 进入来源冷却，不通过换代理硬绕过。

ICP 按 `proxy:节点UUID` 分别保持 5 页 / 8 秒、完成后至少 0.4 秒及单页租约，动态全局在途上限。连续创宇盾拦截逐步冷却 8 / 16 / 24 / 32 秒起、每次增加 8 秒；成功清零连击，额度不重置。健康入口不额外叠加固定 3 秒或 1.6 秒等待，满额后只等剩余窗口。冷却返回后调度器立即改用其他就绪入口，避免等待耗尽页面超时。释放入口会主动唤醒等待任务；不会因另一个入口的长冷却固定休眠。TCP 连接保持复用，验证码认证沿用 20 秒期限、token 沿用上游期限，过期后在原入口预算内刷新。

`ICP_PROXY_CONCURRENCY_PER_NODE` 保持默认 1。多个入口可以并发，同入口增加本地槽位不会增加数据库额度：YMICP 的 `claim_icp_budget` 对每个 `proxy:<节点UUID>` 只发一个页面租约，第二条车道只能排队；而且同一出口的多条会话会各自过期（验证码认证 20 秒 / 5 次），反而增加冷启动。要提速只能增加**独立出口**。独立出口由用户确认；同出口只启用一个入口。所有副本共用数据库，企业来源不再被全局任务锁串行化。

即使把 `ICP_PROXY_CONCURRENCY_PER_NODE` 调到 2，后端调度器的 `used`、`cooldown_until`、`health` 仍按出口 URL 去重，PostgreSQL 也按同一出口 5 页 / 8 秒放行。该行为由 `backend/tests/test_icp_proxy_throttle.py::test_two_lanes_per_egress_share_one_burst_window`（同一出口第 6 页必须等到第 1 页后 8 秒）和 `test_lane_expansion_does_not_multiply_egress_budgets`（预算数组只按出口数展开）锁定。

预热是流水线：`_warmup_ready_proxies` 完成预热或触发 `on_lane_ready` 后激活对应车道并唤醒等待工作协程，查询不再在预热完成前竞争同一出口的共享租约；未完成预热前其它入口可继续服务，全部预热结束（含失败）后也会安全激活。失败主体不再固定两轮放弃，而由自适应尾部收敛循环持续收缩直至全部成功或触发零进展 / 最大轮次 / 最大时长 / 全池真实 429 隔离 / 取消熔断；回归测试见 `backend/tests/test_icp_convergence.py` 与 `test_miit.py::test_second_round_exhaustion_marks_the_final_failure`。

主体终态与计数：`pending`（排队 / 查询中）、`complete`（有记录）、`zero`（明确 total=0）、`failed`（incomplete，附原因）、`unknown`（旧任务未核验）。`GET /api/v1/collection-runs/{id}/icp-companies` 的 `counts` 返回 `pending_state_count` / `complete_state_count` / `zero_state_count` / `failed_state_count` / `unknown_state_count`，五者之和等于 `all_count`；`icp_company_states(run_id)` 提供同样的只读汇总。补查成功会覆盖旧的 failed 状态，不留旧原因。

如果仍慢：分别看成功入口数、WAF 频率、连续失败退避、来源搜索、冷认证及实际分页。官网连通不等于业务查询持续成功；不要用缓存命中当实时性能。完整失败列表见 worker 日志中的 `icp_company_failure`，按运行 ID 过滤。

业务 429 入口保持隔离；取消固定 30 分钟门槛，无明确 Retry-After 时按同一入口的实际受限次数冷却 8 / 16 / 24 / 32 秒并继续每次增加 8 秒。真实业务成功后重置连击；官网连通成功不重置业务受限次数。明确的上游 Retry-After 优先，入口和全局取较长冷却，保留全部请求历史与租约；不会自动轮换代理硬绕过 429。

## 共享预算排障

```sql
SELECT budget_key, cardinality(request_times) AS recorded_pages,
       cooldown_until, lease_id, lease_until
FROM icp_egress_budgets
ORDER BY budget_key;
```

迁移 040 撤销 039 的统一 3 秒完成间距及默认统一平滑，恢复健康入口的 5 次 / 8 秒滚动窗口和 0.4 秒完成间隔；不清空请求历史、租约或冷却。冷却恢复默认最多 6 次共享恢复；查看 `icp_task_pause` 的次数与恢复标记。验证码认证最多复用 5 次；刷新认证不重置页面或 HTTP 历史。

迁移 038 将限流补到每次上游 HTTP，包含认证与 JS 验证。定位 429 查看 `icp_rate_limit_detail` 的原始脱敏业务消息，以及 `icp_page_result` / `icp_page_fetch` 的 `page_kind`（cold/warm）、认证年龄、uses、续期标记和 `icp_http_request` 的实际请求时间；入口预热看 `icp_warmup_summary` / `icp_warmup_entry`；自适应车道看 `icp_lane_adjust`（每次调整）与 `icp_lane_summary`（本轮最终车道数、调整次数、窗口冷页比例）。日志不记录认证 Cookie、token 或代理密码。全量复测前确认共享冷却为零，运行中持续保存日志，完成后再重建 worker，避免丢失诊断。

### 验证冷页 / 热页耗时（短期预热与续期）

1. 重建并重启 `ymicp`、`api`、`worker`，确认三者共用同一 `DATABASE_URL` 与 `ICP_PROXY_CONTROL_TOKEN`。
2. 清空目标企业的完整缓存后发起一次授权范围内的小批量实时查询。
3. 在 ymicp / worker 日志中对比：预热后首查或同会话续页应为 `page_kind=warm` 且耗时接近热页量级；冷握手（未预热或认证刚过期）为 `page_kind=cold`，可接近冷页超时上限。
4. 确认预热与续期请求出现在同一入口的 `icp_http_request` / 预算历史中，且未绕过共享限流；上游业务 429 时不要把较短 partial 耗时当作吞吐提升。

当前预算行为 `proxy:节点UUID`，global 保存 429 冷却，历史 IP 行不再领取。迁移 035 / 036 / 037 / 038 / 039 / 040 / 041 / 042 / 043 / 044 / 045 / 046 必须在新代码前应用；不删除、清零预算来规避限速。

在途租约默认 120 秒，20 秒续租。进程死亡后等待租约自然过期，旧持有者无法释放新租约；浏览器断线时仍执行的请求继续持有租约。数据库不可用时明确失败，检查 DATABASE_URL、迁移 033～044 与数据库连接。

不再复核出口或访问回显服务。若代理可访问百度但检测失败，按工信部目标的 TLS、连接和响应排障；百度可达不能证明工信部可达。

YMICP 原生 `/create/task` 批量执行入口已停用，防止绕过共享预算；工作台的多任务与批量采集继续通过受控查询入口执行，YMICP 历史读取保留。

工信部检测遇到 429 同样写入共享冷却，检测全部停止调度新入口。

## 日志与任务

```bash
docker compose -p asset-workbench logs --tail 200 api worker
journalctl -u ymicp --since "10 min ago" --no-pager
```

```sql
SELECT id, keyword, status, error, icp_cache_hits, icp_live_queries,
       created_at, started_at, finished_at
FROM collection_runs ORDER BY created_at DESC LIMIT 20;

SELECT id, domains, status, phase, progress, discovered, warnings, error,
       heartbeat_at, lease_id
FROM subdomain_runs ORDER BY created_at DESC LIMIT 20;
```

任务等待时检查 worker 是否运行；运行任务依赖 120 秒租约与独立心跳。停止会释放租约并保留已有结果，已经完成的单页写入可能短暂继续。

发版 / 重启时 worker 收到 SIGTERM 后不再领取新任务，等在途任务最多 `WORKER_SHUTDOWN_TIMEOUT_SECONDS`（默认 30 秒）；超时则取消并停止心跳，把仍在 `running` 的任务按 `lease_id` 放回 `queued`，然后关闭连接池。日志里看到 `收到 SIGTERM` / `退出前已把 N 个在途任务放回队列` 即为这条路径；如果只剩 `worker lease expired; requeued`，说明进程是被 SIGKILL 或 `stop_grace_period` 太短。带 `worker 正在重启，任务已重新排队` 错误的 run 是主动交还，不是失败。单个后台循环报 `后台循环 <名字> 连续异常 i/N 次` 时会退避重启该循环，进程继续领任务；只有连续 `WORKER_LOOP_MAX_FAILURES` 次才退出。

## 完整性与缓存

“上游报告 N 条，分页合并后仅获取 M 条”表示数量不完整。程序执行有限恢复，预算耗尽后保留部分结果并标记 partial，不能手工改为成功。投资 / ICP 不按默认 50 页中断，子域名候选不按 10,000 个截断。

```sql
SELECT company_name, reported_total, saved_total, complete, query_version,
       checked_at, expires_at
FROM icp_company_cache ORDER BY checked_at DESC LIMIT 30;

SELECT root_domain, source, jsonb_array_length(hosts) AS hosts,
       refreshed_at, expires_at
FROM subdomain_source_cache ORDER BY refreshed_at DESC LIMIT 30;
```

ICP 非零完整缓存默认 24 小时，明确成功的零结果为 6 小时。数量或版本不匹配强制实时查询，不从旧历史任务回填。被动来源缓存默认 6 小时；429 只冷却来源，不通过轮换代理重试。FOFA / Hunter 未配置 Key 时完全跳过。

子域名所选来源失败、分页缺口或 DNS 持续暂时失败通过结构化状态标记部分成功；未配置 / 未启用来源记 skipped。HTTP 探测与 DNS 发现分队列，慢网站不应阻塞已解析结果入库。

若错误包含 `DNS 超时或暂时失败` / `Temporary failure in name resolution`，先检查 worker 的系统解析器与 Docker DNS 转发。泛解析检测中的随机 `of-...` 名称用于识别泛解析，其暂时失败不等于目标没有子域名。该异常只标记受影响候选的解析缺口与任务不完整，不作为 NXDOMAIN；仍继续其他候选和根域名。取消 / 失租会终止在途工作，未完成根域名不计入已处理数。旧版本已中断的历史任务保留原结果，修复不会把它改成查询成功，需按授权范围重新发起查询。

## SSE 与前端

- 企业：`GET /api/v1/collection-runs/{id}/events`；子域名：`GET /api/v1/subdomain-runs/{id}/events`。
- 检查响应类型 `text/event-stream`、反向代理是否缓冲，以及迁移 026 / 027 / 032 的游标、索引和通知触发器是否存在。
- 监听不可用时 API 会记录日志并回退短轮询；正常监听也每 15 秒保底校验。
- 自动重连通过 `Last-Event-ID` 恢复。子域名完成后应按页请求，导出时才全量拉取；历史列表与详情互斥。
- 前端版本不符时重新构建并复制 `.frontend-dist-local` 后重建 API。

## 验证与备份

```bash
python3 -m pytest backend/tests -q
cd frontend && npx tsc --noEmit -p tsconfig.json
npm run build
```

跨进程数据库回归测试可设置 `WORKBENCH_TEST_DATABASE_URL`，必须是名称以 `_test` 结尾的独立测试库；每个测试只创建 / 清理自己的随机 schema，未配置则跳过该组真实数据库测试。

仅使用模拟 I/O、本机协议测试和隔离 PostgreSQL，不向未授权企业、工信部、FOFA、Hunter 或企业数据源刷量。真实查询必须由用户指定授权目标。

```bash
umask 077
docker compose -p asset-workbench exec -T postgres pg_dump -U workbench workbench > backup.sql
```

恢复前先确认备份与影响范围并停止写入进程，不删除任务、数据库卷或云资源作为常规排障手段。


## 主体补查

详情的“未查到的主体”支持全部分页、逐条和勾选补查。零结果为已完成且 total=0；未知、超时、受限和缺页为待核验或待补查。重查创建独立后台任务、保留原记录，跳过来源发现且选中公司绕过缓存读取。不会重跑整棵关系树或从历史记录回填完整缓存。旧任务的已知失败可依据该任务完整日志补录原因；缺少成功证明时保留 unknown。

## 私有服务器部署

以下示例使用 `/opt/asset-workbench`，将 `user@your-server` 替换为实际 SSH 用户和地址。服务器需安装 Docker 与 Docker Compose v2；裸进程 YMICP 还需要 systemd 和 Python 3.11+。API 默认只监听 `127.0.0.1:8000`，YMICP 只监听 `127.0.0.1:16181`，不会占用公网 80 / 443。

### 首次配置与启动

在服务器准备项目代码，复制 `.env.example` 为 `.env`。首次部署可用 Python 3 生成数据库密码与内部令牌，不向终端打印：

```bash
cp .env.example .env
python3 - <<'PYENV'
from pathlib import Path
import secrets

path = Path('.env')
values = {
    'POSTGRES_PASSWORD': secrets.token_hex(24),
    'ICP_PROXY_CONTROL_TOKEN': secrets.token_hex(32),
}
lines = path.read_text().splitlines()
lines = [line for line in lines if line.split('=', 1)[0] not in values]
path.write_text('\n'.join(lines + [f'{key}={value}' for key, value in values.items()]) + '\n')
path.chmod(0o600)
PYENV
# 裸进程 YMICP（推荐）：
sudo scripts/install-ymicp.sh
docker compose -p asset-workbench -f docker-compose.yml -f docker-compose.server.yml up -d --build
# 或全容器回滚：
# docker compose -p asset-workbench \
#   -f docker-compose.yml -f docker-compose.server.yml -f docker-compose.container-icp.yml \
#   --profile container-icp up -d --build
```

随机生成步骤只用于首次部署。已有 PostgreSQL 数据卷时，修改 `.env` 不会同步修改库内密码；升级应保留现有凭据。API、worker、YMICP 的内部令牌必须一致。

在本机建立 SSH 隧道，随后打开 `http://127.0.0.1:18000`：

```bash
ssh -NT -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 \
  -L 127.0.0.1:18000:127.0.0.1:8000 user@your-server
```

### 镜像仓库不可达时

可在能构建镜像的机器上按“本地重建”生成 API / worker 镜像；容器回滚还需要 YMICP 镜像。裸进程 YMICP 不需要传输镜像。先核对镜像架构与服务器 CPU 架构；以下命令不会自动转换架构。

```bash
docker image inspect asset-workbench-api:latest postgres:16-alpine \
  --format '{{.RepoTags}} {{.Architecture}}'
# 容器回滚时再核对：docker image inspect asset-workbench-ymicp:latest
ssh user@your-server 'uname -m'
docker save asset-workbench-api:latest postgres:16-alpine \
  | gzip | ssh user@your-server 'gzip -d | docker load'
# 仅容器回滚需要：
# docker save asset-workbench-ymicp:latest | gzip | ssh user@your-server 'gzip -d | docker load'
```

服务器使用同一套代码与 `.env`，只加载已有镜像。裸进程 YMICP 先执行 `sudo scripts/install-ymicp.sh`；API / worker 用：

```bash
cd /opt/asset-workbench
docker compose -p asset-workbench -f docker-compose.yml -f docker-compose.server.yml up -d --no-build --pull never
```

### 迁移现有配置与数据

迁移内容包括历史任务、结果、缓存、代理认证和第三方登录状态。备份文件含凭据，只能经受控渠道传输，不能提交 Git。先结束旧实例的查询，停止旧 API / worker / YMICP，保留 PostgreSQL 供备份：

```bash
umask 077
docker compose -p asset-workbench stop api worker ymicp
docker compose -p asset-workbench exec -T postgres \
  pg_dump -U workbench -d workbench --format=custom --no-owner --no-acl > workbench.dump
```

在目标服务器建立权限为 700 的 `backups/` 目录，将备份传入并限制为 600。**以下恢复步骤仅适用于全新空库**；已有目标库应先备份并明确替换范围，不能直接覆盖。

```bash
cd /opt/asset-workbench
docker compose -p asset-workbench -f docker-compose.yml -f docker-compose.server.yml up -d --wait postgres
chmod 600 backups/workbench.dump
docker compose -p asset-workbench -f docker-compose.yml -f docker-compose.server.yml exec -T postgres \
  pg_restore -U workbench -d workbench --exit-on-error --no-owner --no-privileges < backups/workbench.dump
docker compose -p asset-workbench -f docker-compose.yml -f docker-compose.server.yml up -d --no-build --pull never
```

API / worker 启动会应用尚未执行的迁移。按表行数与配置摘要核对迁移结果，不打印明文；登录会话仍受原有效期限制。迁移后停止使用独立数据库的旧应用实例，避免同一批代理同时被两份预算调度。

### 部署核验

048 随 API / worker 启动增量迁移，无预算清表或窗口重置。后端修改后用 `Dockerfile.local` 重建 api / worker（compose bake 失败时直接 `docker build -f Dockerfile.local`），再按已有 compose 项目 `asset-workbench` 更新服务；本修改同时涉及 `scripts/ymicp_patched.py` 与 `scripts/ymicp_icp_budget.py`，需同步更新独立 YMICP 运行产物并重启其服务，不能只换 API 镜像。`ICP_PROXY_REQUEST_GAP_SECONDS` 的 compose fallback 已与 `.env.example` 对齐为 1.0 秒；数据库至少 0.4 秒、每入口单页不变，全局容量由迁移 052 按健康入口数动态计算。

只读检查 `/api/v1/proxy-pool/settings`（不应再 404/405）、`/api/v1/settings` 的 `proxy_summary`、`/api/v1/overview` 与两个 `/progress` 接口。预算库故障应暂停投资查询，不能出现“回退到进程内预算”；ICP 未验证手动入口会被拒绝，active 持久池则能通过 YMICP 准入。遥测未知总量为 null 是正常状态；子域内部队列尚未暴露时只显示持久化结果的计数。查看 `icp_lane_summary.auth_reasons` 及 YMICP diagnostics 中原因分组，区分正常认证续期和出口变更。

离线基准使用 `python scripts/benchmark_10x_replay.py --repeats 3 --output /tmp/replay.json`，JSON 保存固定夹具、基线 SHA、候选 SHA/dirty、逐次企业 / 关系 / 主机 / HTTP 富化集合 hash、物理请求数和中位数。现回放真实执行旧 / 新子域引擎、CT 适配器、DNS / HTTP 队列和代理传输，企业 / ICP 完成后再移交 70 根域，最终等待全部 HTTP 刷写；不再用固定槽位下游模型代替引擎。场景 S 为 40 健康出口、10000 候选；2546 主体纯 ICP 冷缓存单独报告。外部 I/O、时钟、仓储为夹具，不是生产吞吐；PostgreSQL 约束另以两个数据库变量的全量测试验收，仍需点名授权的生产验证。

```bash
cd /opt/asset-workbench
docker compose -p asset-workbench -f docker-compose.yml -f docker-compose.server.yml ps
curl -fsS http://127.0.0.1:8000/api/health
```

检查服务健康、静态资源、只读结果接口、端口绑定和迁移数量即可，不需要为了部署验证再发起完整第三方查询。`/api/health` 的 `status` 应保持 `ok`，同时查看只读 `credentials_key_ok` 是否与部署注入的 `SUBDOMAIN_CREDENTIALS_KEY` / 文件一致；它为 false 只影响 FOFA/Hunter 等加密凭证，不应导致企业 / ICP / 代理池不可用。`.env` 和备份保持 600 权限；不要把后台没有账号保护的接口直接暴露到公网。

## 子域名凭证迁移 050 与恢复

升级前结束查询、停止所有旧 API / worker，备份数据库，并为新 API 与 worker 注入同一个 `SUBDOMAIN_CREDENTIALS_KEY` 或挂载同一 `SUBDOMAIN_CREDENTIALS_KEY_FILE`。可用 `python -c 'from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())'` 在受控终端生成密钥，再放入部署环境的 secret 配置；不要把输出贴到工单、日志或 Git。现有 compose 需通过部署环境覆盖文件为两个容器传入该环境项，或挂载同一个 0600 secret 文件；容器内各自生成开发密钥不可用于生产。

050 只建表，旧 FOFA / Hunter 明文由应用首次读取时在同一事务中加密迁入、清空旧列。新表存在后，旧表不再参与密钥读写；DELETE 不会复活旧密钥。迁移失败回滚整个事务，不把明文复制到新表。不允许仍运行旧应用向旧列继续写入。

生产默认不自动生成密钥。开发 / 单机测试须明确 `SUBDOMAIN_CREDENTIALS_ENV=development` 或 `test`，稳定密钥写入 0600 本地文件；路径可用 `SUBDOMAIN_CREDENTIALS_DEV_KEY_FILE` 指定。API / worker 共用文件。文件丢失、主密钥不同或密文损坏不再阻断企业采集 / ICP / 代理池 / 设置页 / worker 循环：对应来源在目录中显示 `configured=false` 与 `credential_error`（`CREDENTIALS_KEY_UNAVAILABLE` / `CREDENTIALS_CORRUPTED`），清空该源凭证后可自助恢复；`/api/health` 只读暴露 `credentials_key_ok`。恢复匹配的备份密钥才能解开旧密文，不能靠重启生成新密钥。密钥必须随数据库备份单独保管。

后端改动本地重建：

```bash
docker build -f Dockerfile.local -t asset-workbench-api:latest .
docker compose -p asset-workbench up -d --no-build api worker
```

确保本地前端构建目录已按原流程准备，且两个服务使用新镜像与相同 secret 配置。只读检查目录与旧设置的 configured 状态；不要打印内部 runtime_config，也不要为验收而实弹调用收费来源。子域任务要求健康通用代理，可用已批准 global_ok 池；Hunter 仍要求显式 cn 的已验证国内业务入口，unknown 不归为国内，且不探测出口 IP。池节点地域为 region，手动入口为 region_hint；优先已知 region，否则使用已知 hint。检查 overview 的 routable / ready / cooling / probing / dead / disabled / cn_ready / global_ready，并确认未准入公开候选未混入 ICP 或 Hunter。

验证与离线基准：

```bash
/tmp/workbench-test-venv/bin/python -m pytest backend/tests -q
PYTHONPATH=backend /tmp/workbench-test-venv/bin/python scripts/benchmark_subdomain_stream.py --repeats 3 --output /tmp/subdomain-stream-benchmark.json
```

单独子域流式基准从 git 对象 34f8585 加载旧实现，输入 13 来源、20% 跨源重复与 50 ms HTTP 夹具，核对结果和 sources 并集；新引擎按其夹具中的健康入口数伸缩，不再是两侧固定 20 槽对照，不承诺所有负载达到 10 倍。DNS 记录 / SRV 回放单独核验旧 26 HTTP / 根、新 0 HTTP / 根。整体闸门请使用上面的 benchmark_10x_replay，隔离库全量验证同时设置 WORKBENCH_TEST_DATABASE_URL 与 PROXY_SOURCES_TEST_DATABASE_URL，均指向临时 *_test 库，完成后停止并清理自建临时集群。


升级本次热修需应用 051 / 052，重建 `Dockerfile.local` 的 api / worker 及 `Dockerfile.ymicp` 的 YMICP，前端重新构建。同步设置所有进程 `ICP_GLOBAL_MAX_INFLIGHT`、`ICP_PAGE_TIMEOUT_SECONDS`；旧 88/60 秒 YMICP 硬超时会被新页面上限钳制。已验证健康池自动准入，旧手动入口由后台默认每 6 小时（加确定性抖动）补做天眼查地域验证，未通过不参与企业查询；ICP 继续按独立能力选路。无须重建数据库或清预算。

### 企业任务只使用启动时入口

检查任务开始后是否有正常 tyc_ok 恢复及相应入口预算增长；节点总数不能证明实际参与。运行期资格按需最多每秒刷新一次，预算等待也会重新检查；数据库读取失败应暴露错误，不以旧资格继续派发。禁用撤销生效有最多一秒缓存延迟，在途请求仍安全收尾。不要通过清预算、重启或批测全部入口来修复吞吐。回归使用 `backend/tests/test_runtime_tyc_routes.py` 与隔离 PostgreSQL；本地同图谱调度对照为 `PYTHONPATH=backend:backend/tests python backend/tests/benchmark_runtime_routes.py`，不代表线上倍数。部署仍按 Dockerfile.local 重建 api/worker，由发布方统一安排，并复测多个健康入口实际参与和总耗时。
## ICP 耗时归因（Item 74）

统一实测时保留 worker 与 YMICP 的逐条结构化日志及时间戳，不只保留汇总计数：

- `icp_phase`：`run_id`、`company`（主体阶段）、`phase`、`started_at`（Unix 秒）、`elapsed_seconds`（单调时钟）、`outcome`（正常返回或异常类）、`error_origin`（按错误来源区分 `upstream_429`、`local_shared_cooldown`、`entry_cooling`、`route_wait_timeout`、`active_budget_timeout`、`waf_blocked`、`proxy_error`、`page_timeout`、`page_error`）。阶段包括 input_wait、register、cache_restore、slot_wait、lane_wait、route_wait、adapter_request、persist_complete、company_attempt、cooldown_wait、retry_backoff。`route_wait`、`cooldown_wait`、`slot_wait` 不计入单企业 80 秒活跃预算。company_attempt 包含子阶段，不能相加；其 ok 仅表示正常返回，业务结果仍以主体终态为准。
- `icp_convergence_summary`：自适应尾部收敛总轮次 `convergence_rounds`、连续零进展计数 `zero_progress_streak`、熔断原因 `breaker_reason`、已完成数与失败数。
- `icp_input_batch`：批量输入数、命中数、实时数、现有 pending、force_live。`input_wait` 表示消费者等待输入，只有同期无积压/在途时才支持上游饥饿判断，且不包含上游入队前的计算时间。
- `icp_queue_take`：主体每次入队到取出秒数、队列大小、是否第二轮。重入队会重置计时，等待车道和冷却另记；首轮/二轮重试边界结合既有 `icp_company_retry_round` 日志。
- `adapter_request` 包含本地 HTTP、适配器预算等待、认证与业务请求，记录失败和取消，路由仅记录本轮索引/代数。YMICP `icp_budget_timing` 进一步区分调用 limiter 后到 operation 入口的 budget_wait_seconds，以及 operation_and_release_seconds（配置复核、认证、业务、本地处理、释放）。operation_entered=false 表示预算期间已失败/取消；初次配置查验在此计时外。
- 既有 `icp_page_fetch` / `icp_page_result` 保留 cold/warm、auth_reason、timings_ms（auth/query）；认证和 query 内仍包含物理 HTTP 的共享预算等待，不能称为纯网络耗时。失败可能没有认证子阶段诊断；不要将缺失值补零。跨服务通过主体、页号与日志时间关联；并发任务同主体时不能唯一关联，需保留单任务采样条件。

并发 span 总和不是墙钟；进度中的 inflight 是运行主体数，不等于有效页面租约数。稀疏租约采样峰值不是实际峰值。持久化 span 当前只单列完整结果路径，部分结果/失败状态写入包含于主体 span。未增加数据库计数、改变 24/6 小时缓存 TTL 或认证/限流合同。日志不新增代理凭据、Cookie 或认证 token。

此变更含 YMICP 预算包装日志，后续授权部署需同时重建 worker/API（Dockerfile.local）和 YMICP 镜像；只更新 worker 会缺少预算分解。本地无 Docker 的验证环境可用隔离 PostgreSQL 与 MockTransport，不代表验证了真实镜像和网络吞吐。

若投资页持续失败，先看 `tyc_investment_attempt` 的 scope/gid/page、http_status、error_code、denial、message_hash，以及 `tyc_investment_page_terminal` 的 reason / complete / evidence / skipped。`denials_persistent` 表示每个当前 tyc_ok 出口在最近 10 分钟内至少两次拒绝；`retry_budget_exhausted` 表示 8 个有请求轮次或 30 分钟硬截止先到，证据不完整（截止后零新 claim / 零新 transport），`skipped` 会列出被 419 / 冷却 / 预算挡住而未询问的出口及原因，这些出口不算拒绝证据；其字段为 scope / reason / http_status / delay_seconds / asked_before / sent / observed_at，reason 区分 not_asked、paid_but_not_sent、sent_without_denial、in_flight_before_deadline、egress_cooldown、investment_cooldown、budget_deferred。跨截止的在途 302004/401/403 在 `in_flight` 中标注 in_flight_before_deadline，只作诊断。终态不是额度或账号结论。未发请求不应有物理日志或预算票。不要用刷新资格、复制会话或代理轮换硬绕过限流；如需新增出口，只能走正常 tyc_ok 检测并继续受每出口 50/min 与冷却约束。

ICP 失败后的备用入口探测/预热由现有激活任务统一管理；失败页先释放本地入口并允许重试已就绪入口，不再同步等待备用认证完成。共享页面租约、物理预算、认证及退避规则保持，任务结束或取消时回收备用激活。
