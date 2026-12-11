# 信息收集工作台（Information Collection Workbench）

面向已授权企业资产测绘与备案核验任务的持久化情报收集工作台，基于 **FastAPI + PostgreSQL + 独立异步 Worker + React 19 / Ant Design 6 + YMICP** 构建，提供企业股权穿透、工信部 ICP 备案高并发采集、多来源代理池治理以及模块化流式子域名收集能力。

> 所有业务 HTTP 采集与探测请求均严格通过已配置并检测通过的代理池发起，不在代理缺失或运行失效时静默降级为直连（仅 DNS 验证使用系统解析器，显式配置 `HUNTER_EGRESS_MODE=direct` 的 Hunter 代理采集场景除外）。请仅针对明确获得授权的企业、域名及核验目标使用本系统。

---

## 核心能力

### 1. 企业股权穿透（Tianyancha）
- **单一保留数据源**：内置并专注于天眼查（`tianyancha`）数据通道，按层执行广度优先穿透，支持穿透深度 `1–5` 级与最小持股比例阈值 `0–100%`（分支机构 `include_branches` 暂不支持；`fields` 默认 `["invest"]`，当前运行期仅实际采集并输出 `invest`，`partner` 仅作接口枚举保留、暂不返回股东结果）。
- **未知持股比例非阻塞保留**：对上游未返回明确比例的节点保留为 `holding_unknown=true`（`holding_percent=NULL`）并继续向下穿透与关联 ICP 查询，不在结果统计中伪造数值或阻断任务；列表与导出支持按“比例未知”独立筛选、排序与展示。
- **真实报错折叠与出口级流控**：收集任务保留可核对的多条真实报错样本并做计数折叠展示。天眼查客户端按代理出口独立实例化，在 PostgreSQL 上为每个出口维护投资页 `50 次/分钟` 规划配额与 `60 次/分钟` 硬顶滑窗；遇到 `302004`、登录墙或 HTTP `401/403` 时在页内执行逐级退避（`60s` 起最高 `600s`、最多 `8` 个有效请求轮次或 `30 分钟` 硬截止）并自动切换运行期仍健康的 `tyc_ok` 出口，清晰区分全出口持续拒绝（`denials_persistent`）与预算耗尽（`retry_budget_exhausted`）及未询问原因（`skipped`）。

### 2. 工信部 ICP 备案高并发采集与自适应收敛（MIIT / YMICP）
- **流式协同与严格完整性核验**：在企业穿透进行过程中即同步对根企业及符合命名规范的子公司启动 ICP 查询；单页大小固定为 `26`，按 `(domain, serviceLicence)` 等核心字段去重，**仅当去重后唯一记录数严格等于上游返回 `total` 时才标记主体为 `complete`**（含合法零备案 `record_count=0`）。非完整结果绝不写入完整缓存（有备案默认缓存 `24h`，零备案缓存 `6h`）。
- **跨进程 PostgreSQL 共享物理预算**：API、Worker 与 YMICP 共同遵循 PostgreSQL `icp_egress_budgets` 账本，按独立出口节点（`proxy:<node_uuid>`）管理 **1 个在途页面租约**（`120s` TTL、`20s` 心跳）、**8 秒内最多 5 次**物理请求窗口与完成后至少 **0.4 秒**间隔（配置默认 `ICP_PROXY_REQUEST_GAP_SECONDS=1.0s`），全局并发由 `ICP_GLOBAL_MAX_INFLIGHT` 控制（默认 `0`，随当前可路由健康入口动态缩放，上限 `256`）。页面认证、JS 挑战（`ymicp_jsl`）、验证码校验、业务翻页与探测均纳入同一物理 HTTP 预算计数。
- **运行期热接入、探活与流式预热**：运行中按需随车道激活并发执行两步探活（TCP 握手 + 工信部首页，`ICP_PROBE_CONCURRENCY=20`）与并发预热（`ICP_WARMUP_CONCURRENCY=8`）；同时按 `ICP_RUNTIME_ROUTE_REFRESH_SECONDS=30` 周期动态接纳新配置或已恢复的健康出口，并及时撤销被停用或异常下线的出口（`global_ok` 不再作为 `icp_ok` 的前置条件）。
- **本地退避与上游 429 严格分离**：创宇盾拦截仅按单个出口触发 `8s` 起线性递增退避（封顶 10 次即 `80s`）并降低单口节奏，业务成功后清零；只有上游真实 `429` 才触发跨进程 `global` 共享冷却并在复发时本轮隔离对应出口，确保“等待共享预算/本地冷却”不会误计数或牵连健康入口。仅 TCP/代理连接级硬失败才累计 `consecutive_failures` 将出口置为 `dead` 并按指数退避探测恢复。
- **预算解耦、自适应车道与有界尾部收敛**：`route_wait`（默认 `120s`）、`cooldown_wait` 与队列排队耗时完全不占用单企业 **`80s` 活跃查询预算**；支持基于可避免认证过期率（`avoidable_ttl_expiry_ratio`）的活跃车道自适应调节；主队列完成后自动执行**有界自适应尾部收敛**（轮次上限 `15`、连续零进展 `3` 轮或总时长 `1800s` 熔断），亦支持针对特定未完成/失败主体发起 `retry-icp` 增量补查子任务。

### 3. 多来源代理池治理（Proxy Pool & Inventory）
- **手动节点与 SSRF 防护**：支持 HTTP / HTTPS / SOCKS5 / SOCKS5h 节点单条维护与批量导入（单批最多 `1000` 条，`only_healthy` 可过滤无效节点），分离用户开关（`enabled`）与运行期健康态（`configured`/`testing`/`ok`/`error`/`dead`），默认阻断私网/回环地址（可通过 `PROXY_ALLOW_PRIVATE_ENDPOINTS` 控制）。
- **精选公开渠道与 Hunter 自动补池**：保留高信噪比“全网高产免费代理聚合”（MaximilianFeix 清单，支持 `jsDelivr -> ghproxy -> raw.githubusercontent.com` 镜像回退、`10s / 4 MiB / 30000` 条限制与条件缓存）及配置 API Key 后可用的 **Hunter 精准代理**（按高频端口互斥分片、受 `hunter_daily_budgets` 每日点数预算与核销/退回账本约束，显式支持 `HUNTER_EGRESS_MODE=proxy|direct`）。
- **两级异步测活与能力隔离**：Stage 1（TCP/CONNECT/SOCKS 握手）与 Stage 2（TLS + HTTPS 验证）并发探活，并支持独立国内工信部兜底校验（`beian.miit.gov.cn:443`）；按协议与目标连通性分别授予 `icp_ok` / `tyc_ok` / `global_ok` 能力（SOCKS4 仅用于通用池），失败候选进入指数退避墓碑（`15m -> 1h -> 6h`），人工拒绝节点（`approval=deny`）持久隔离。
- **受保护只读授权清单通道**：可选通过 `docker-compose.proxy-inventory-admin.yml` 部署只读受限容器 `proxy-inventory-admin`，监听受文件权限保护的 Unix Domain Socket（默认 `/run/asset-workbench/proxy-inventory-admin.sock`，`0600`），由运维 CLI（`python -m app.proxy_inventory_cli`）或 SSH 隧道经 UDS 调用，直接校验只读挂载的授权代理 JSON 清单并写入 PostgreSQL 完成节点同步与探活（依赖 `postgres` 与 `MIIT_API_URL`），不调用 `api` 容器，与公网入口物理隔离。

### 4. 模块化流式子域名收集与 Fernet 凭据中心
- **异步流式管线**：整合被动来源并发拉取、分级字典爆破（`small` / `medium` / `large`）与可选 AltDNS 变体生成，随后流入 `128` 并发 `dnspython` 系统解析器做 A/AAAA 验证、三点泛解析指纹识别与 CNAME CDN 判断，验证即刻落库 `subdomain_results`，并可选基于已验证代理池发起 80/443 IP 钉扎（`PinnedProxyTransport`）HTTP 存活性与网页元数据（`web_metadata`）抓取。
- **扩展数据源目录与加密凭据隔离**：内置默认免费开源源（`crtsh`、`certspotter`、`hackertarget`、`rapiddns`、`urlscan`、`wayback`、`dns_records`、`srv_records`），并支持按需配置密钥启用的商业/第三方源（`fofa`、`hunter`、`quake`、`zoomeye`、`shodan`、`censys`、`securitytrails`、`virustotal`、`chaos`、`fullhunt`、`github`、`cloudflare` 等），同时包含 `auth_mode=optional` 的 `netlas`（无密钥可跳过或按账户套餐尝试）。所有源密钥采用 Fernet 对称加密独立落库（`SUBDOMAIN_CREDENTIALS_KEY[_FILE]`），永不向前端回传明文，并使用 `If-Match` 乐观并发版本控制。

### 5. 现代化情报工作台前端
- 基于 **React 19 + TypeScript 5.7 + Ant Design 6 + Vite 6**，提供总览工作台、合并扫描任务中心、任务实时进度/完整度与主体补查详情、子域名源与密钥中心、代理池与来源策略管理、系统设置（深浅色主题）及全量导出（企业/ICP `.xls` 双工作表、子域名按 `after_id` 流式分页全量拉取导出）。

---

## 系统架构与服务组成

系统由 `postgres`、`api`、`worker`、`ymicp`（默认宿主 systemd 进程，亦可通过 Compose profile 启动容器版）以及可选只读管理服务 `proxy-inventory-admin` 组成：

```mermaid
flowchart LR
    UI["Browser UI (React 19 + AntD 6)"] -->|"HTTP / SSE (127.0.0.1:8000)"| API["api (FastAPI + Uvicorn)"]
    API <-->|"SQL / LISTEN-NOTIFY"| PG[("postgres (PostgreSQL 16)")]
    WORKER["worker (collect / subdomain / proxy-pool)"] <-->|"SKIP LOCKED / Budgets / Results"| PG
    WORKER -->|"via Verified Proxy Pool"| TYC["Tianyancha / Subdomain Sources / HTTP Probes"]
    WORKER -->|"DNS (System Resolver)"| DNS["System DNS / /etc/resolv.conf"]
    WORKER -->|"HTTP API (127.0.0.1:16181)"| YMICP["ymicp (ICP_Query + Patch)"]
    YMICP <-->|"icp_egress_budgets & Leases"| PG
    YMICP -->|"via Verified Proxy Pool"| MIIT["MIIT ICP (beian.miit.gov.cn)"]
    OPS["Ops CLI / SSH Tunnel"] -->|"UDS (0600)"| ADMIN["proxy-inventory-admin (Optional RO Container)"]
    ADMIN <-->|"Validate RO JSON / Direct Sync"| PG
    ADMIN -->|"Probe (MIIT_API_URL)"| YMICP
```

| 组件 | 镜像 / 运行形式（`docker-compose.yml`） | 默认监听 / 通信方式 | 核心职责 |
| --- | --- | --- | --- |
| `postgres` | 镜像 `postgres:16-alpine`（未显式指定 `container_name`） | Compose 内网 `5432` | 持久化存储任务、主体、结果、代理池、Fernet 密文及跨进程 ICP/投资限流账本（表结构 `001`–`057` SQL 迁移由 `api` / `worker` 启动时执行，不由 Postgres 镜像自身执行） |
| `api` | 镜像 `asset-workbench-api:latest`（未显式指定 `container_name`） | `127.0.0.1:8000:8000` | 托管 `frontend/dist` 静态产物，启动时执行 `Repository.migrate()`（`001`–`057` SQL 迁移），处理 REST API（供前端在浏览器端生成 `.xls` 导出）及基于 `PostgresEventHub` 的 SSE 实时事件流 |
| `worker` | 镜像 `asset-workbench-api:latest`（`python -m app.worker`，未显式指定 `container_name`） | 无对外端口（`stop_grace_period: 40s`） | 启动时执行 `Repository.migrate()`；运行任务异常恢复（`recover`）、企业/ICP（`collection`）、子域名（`subdomain`）及代理池测活/来源调度（`proxy-pool`）循环 |
| `ymicp` | **默认宿主 systemd**（`/opt/ymicp`）；容器回滚使用镜像 `asset-workbench-ymicp:latest`，`container_name: ymicp`（`docker-compose.server.yml` 覆盖为 `asset-workbench-ymicp`） | `127.0.0.1:16181` | 承载基于 `HG-ha/ICP_Query`（`v0.7.6`）+ 工作台补丁的工信部签名/JS 挑战/验证码与分页查询 |
| `proxy-inventory-admin` | 可选只读容器（镜像 `asset-workbench-api:latest`，profile `proxy-inventory-admin`，未显式指定 `container_name`） | Unix Domain Socket（默认 `/run/asset-workbench/proxy-inventory-admin.sock`，`0600`） | 无 TCP 监听且不调用 `api`；由运维 CLI 或 SSH 隧道经 UDS 调用，校验只读挂载的授权代理 JSON 文件并直接向 PostgreSQL 写入同步与探活结果（依赖 `postgres` 与 `MIIT_API_URL`） |

---

## 目录结构

```text
.
├── backend/
│   ├── app/
│   │   ├── main.py                     # FastAPI 入口、静态资源托管、任务/代理/设置 REST & SSE 路由
│   │   ├── worker.py                   # 异步任务监督循环与优雅退出调度
│   │   ├── settings.py                 # Pydantic Settings 集中环境变量与边界校验
│   │   ├── models.py                   # API Pydantic 请求/响应模型与状态定义
│   │   ├── collector.py                # 股权穿透、流式 ICP 发现与运行期多出口调度
│   │   ├── miit.py                     # ICP 客户端、YMICP 适配、自适应车道、尾部收敛与健康状态机
│   │   ├── icp_budget.py               # 跨进程 PostgreSQL ICP 页面租约与物理请求预算（API/Worker/YMICP 共用）
│   │   ├── proxy_pool.py               # 手动代理池、能力隔离与后台周期检测
│   │   ├── pinned_http.py              # 基于已验证代理的 IP 钉扎 HTTPS/HTTP 传输适配
│   │   ├── hunter.py & hunter_proxy_pool.py  # Hunter 端口分片查询、配额账本与补池逻辑
│   │   ├── routes_overview.py          # 总览聚合与 4 阶段流水线进度计算路由
│   │   ├── routes_proxy_sources.py     # 代理公开来源、采集运行记录与受限清单同步路由
│   │   ├── routes_subdomain_sources.py # 子域名源目录、Fernet 凭据更新与源测活路由
│   │   ├── subdomains.py & subdomain_sources.py  # 子域名任务编排与 Fernet 凭据中心
│   │   ├── providers/                  # 企业数据上游抽象、分页器与天眼查通道实现
│   │   ├── proxy_sources/              # MaximilianFeix / Hunter 等代理源插件、两级并发探活器与服务编排
│   │   └── subdomain_engine/           # catalog.json、字典 tiers、系统解析器 DNS 验证、流式管线与 HTTP 探测
│   ├── migrations/                     # 001–057 PostgreSQL 正向迁移脚本与 down/ 回滚参考
│   ├── tests/                          # 后端 pytest 单测、Postgres 夹具测试与本地路由基准
│   ├── pyproject.toml & requirements.txt
├── frontend/
│   ├── src/
│   │   ├── App.tsx                     # Hash 路由表与惰性加载页面壳层
│   │   ├── pages/                      # Overview / Tasks / TaskDetail / SubdomainSources / ProxySettings / Settings
│   │   ├── components/                 # NewScanDrawer、CollectionResults、SubdomainResults、ProxyNodes 等
│   │   ├── api.ts & export.ts          # 统一 REST/SSE 客户端及分页导出逻辑
│   │   └── style-lab/                  # 独立样式实验入口
│   ├── tests/                          # 前端 Node test 回归套件
│   └── package.json
├── scripts/
│   ├── install-ymicp.sh                # 宿主裸进程 YMICP 安装与补丁脚本（systemd）
│   ├── ymicp_patched.py & query_routes_patched.py & batch_routes_patched.py  # YMICP 补丁与并发适配
│   ├── ymicp_jsl.py & ymicp_icp_budget.py  # 创宇盾 JS 挑战破解与 YMICP 侧预算适配
│   ├── sync_proxy_inventory.py         # 只读授权代理清单同步脚本
│   └── benchmark_*.py & verify_hunter_syntaxes.py  # 离线压测与语法校验脚本
├── third_party/ICP_Query/              # 上游 HG-ha/ICP_Query v0.7.6 源码与基础配置
├── docs/                               # 系统架构、运行排障、性能审计、基准报告与示例截图
├── docker-compose.yml                  # 基础编排（postgres / api / worker + container-icp profile）
├── docker-compose.container-icp.yml    # YMICP 容器回滚覆盖配置
├── docker-compose.local.yml            # 使用 Dockerfile.local 复用 .frontend-dist-local 构建
├── docker-compose.server.yml           # 私有服务器命名覆盖配置
├── docker-compose.proxy-inventory-admin.yml  # 可选 UDS 只读代理清单同步服务编排
├── Dockerfile & Dockerfile.local & Dockerfile.ymicp
└── .env.example
```

---

## 快速开始

### 1. 环境准备
- Docker Engine 与 Docker Compose v2
- 若使用默认推荐的宿主裸进程 YMICP：Linux + systemd + Python `3.11+`（推荐 `3.12`，补丁使用 `asyncio.timeout`）+ 本机或宿主机可达的 PostgreSQL 16
- 若需本地构建前端 / 运行测试：Node.js 22（`Dockerfile` 采用 `node:22-alpine`）、Python `>=3.12`

### 2. 配置环境变量与 Fernet 主密钥
复制示例环境文件：

```bash
cp .env.example .env
```

生产环境（`SUBDOMAIN_CREDENTIALS_ENV=production`）下若需在界面配置 FOFA / Hunter 等需要密钥的数据源，**必须**预先生成并设置 `SUBDOMAIN_CREDENTIALS_KEY`（或通过 `SUBDOMAIN_CREDENTIALS_KEY_FILE` 挂载 `0600` 密钥文件），且确保 `api` 与 `worker` 使用完全一致的密钥：

```bash
python3 -c 'from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())'
```

> 说明：即使暂不配置 `SUBDOMAIN_CREDENTIALS_KEY`，系统仍可正常启动并运行企业穿透、ICP 采集、手动代理池及免密钥子域名源；`/api/health` 会将 `credentials_key_ok` 报告为 `false`，仅禁用加密凭据写入。

### 3. 启动服务

#### 方式 A：全容器一键体验（推荐本地快速拉起）
直接启用 `container-icp` profile，由 Compose 同网段托管 `postgres`、`ymicp`、`api` 与 `worker`（无需宿主单独安装 YMICP 或向宿主暴露 PostgreSQL 端口）：

```bash
docker compose -p asset-workbench \
  -f docker-compose.yml -f docker-compose.container-icp.yml \
  --profile container-icp up -d --build
```

#### 方式 B：宿主裸进程 YMICP + Compose 容器（推荐长期/高并发部署）
1. 在宿主机安装或升级 `ymicp.service`（部署到 `/opt/ymicp`，监听 `127.0.0.1:16181`，环境文件位于 `/etc/default/ymicp`）：

```bash
sudo scripts/install-ymicp.sh
```

2. 确认 `/etc/default/ymicp` 中的 `DATABASE_URL` 与 `ICP_PROXY_CONTROL_TOKEN` 与 `.env` 中 `api` / `worker` 完全一致（提示：基础 `docker-compose.yml` 默认未将 `postgres:5432` 映射至宿主机端口；裸进程 YMICP 需通过宿主机 PostgreSQL 或自行增加 `127.0.0.1:5432:5432` 端口映射访问同一数据库实例），随后启动应用服务：

```bash
docker compose -p asset-workbench up -d --build
```

更多裸进程部署、容器回滚与私有服务器 SSH 隧道运维操作请参考 [裸进程部署 YMICP](docs/OPERATIONS.md#裸进程部署-ymicp) 与 [私有服务器部署](docs/OPERATIONS.md#私有服务器部署)。

### 4. 本地源码开发与增量重建
- **后端热开发（宿主机直连本地 PostgreSQL 与 YMICP）**：

```bash
python3 -m pip install -r backend/requirements.txt
cd backend
uvicorn app.main:app --reload --host 127.0.0.1 --port 8000
# 另开终端启动 Worker：
python -m app.worker
```

- **前端本地开发**：

```bash
cd frontend
npm ci
npm run dev
```

- **免 Docker 重复 npm install 的本地镜像重建（`Dockerfile.local`）**：

```bash
cd frontend && npm run build && cd ..
mkdir -p .frontend-dist-local && cp -R frontend/dist/. .frontend-dist-local/
docker build -f Dockerfile.local -t asset-workbench-api:latest .
docker compose -p asset-workbench -f docker-compose.yml -f docker-compose.local.yml \
  up -d --no-build --force-recreate api worker
```

### 5. 验证访问
- 打开浏览器访问：`http://127.0.0.1:8000`
- 健康检查：`curl -s http://127.0.0.1:8000/api/health`（预期返回 `{"status":"ok","credentials_key_ok":true}` 或当未配置主密钥时 `credentials_key_ok:false`）。
- 进入 **`#/proxies`** 页面添加并检测至少一个 HTTP / HTTPS / SOCKS5 代理，确认具备相应目标能力（`tyc_ok` / `icp_ok`）后再发起任务。

---

## 核心环境变量与默认值

以下默认值均核对自 [backend/app/settings.py](backend/app/settings.py)、[docker-compose.yml](docker-compose.yml)、[.env.example](.env.example)、[backend/app/miit.py](backend/app/miit.py) 与 [scripts/query_routes_patched.py](scripts/query_routes_patched.py)：

### 基础、数据库与 Worker 生命周期

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `DATABASE_URL` | `postgresql://workbench:workbench@localhost:5432/workbench` | PostgreSQL 连接串（Compose 中默认指向 `@postgres:5432/workbench`） |
| `POSTGRES_PASSWORD` | `workbench` | Compose Postgres 密码（仅编排使用） |
| `DATABASE_POOL_MIN_SIZE` | `2` | `asyncpg` 连接池最小连接数（默认 `2`，无硬编码范围校验） |
| `DATABASE_POOL_MAX_SIZE` | `20` | `asyncpg` 连接池最大连接数（默认 `20`，无硬编码范围校验） |
| `API_HOST` / `API_PORT` | `0.0.0.0` / `8000` | API 容器内监听地址与端口（Compose 宿主机映射 `127.0.0.1:8000:8000`） |
| `WORKER_CONCURRENCY` | `2` | 企业/ICP 采集消费者并发循环数（默认 `2`，无硬编码范围校验） |
| `SUBDOMAIN_WORKER_CONCURRENCY` | `2` | 子域名任务消费者并发循环数（默认 `2`，无硬编码范围校验） |
| `WORKER_POLL_SECONDS` | `1.0` | Worker 空闲轮询与心跳基线间隔秒数（默认 `1.0`，无硬编码范围校验） |
| `WORKER_LEASE_SECONDS` | `120` | Worker 任务租约超时秒数（默认 `120`，无硬编码范围校验） |
| `WORKER_SHUTDOWN_TIMEOUT_SECONDS` | `30.0` | 收到终止信号后等待在途任务优雅收尾上限（`1–600`，需小于 `stop_grace_period: 40s`） |
| `WORKER_LOOP_MAX_FAILURES` | `10` | 单监督循环连续异常退出上限（`1–100`） |
| `WORKER_LOOP_RESTART_SECONDS` | `2.0` | 监督循环异常重启等待秒数（`0.1–60`） |

### 安全、Fernet 凭据与只读授权清单

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `SUBDOMAIN_CREDENTIALS_ENV` | `production` | 运行模式（`production` 下缺失有效 Fernet 密钥时不自动生成并仅降级凭据模块） |
| `SUBDOMAIN_CREDENTIALS_KEY` | `""` | Base64 编码的 32 字节 Fernet 主密钥（`api` 与 `worker` 须一致） |
| `SUBDOMAIN_CREDENTIALS_KEY_FILE` | `""` | 从只读密钥文件加载主密钥的路径（与上项二选一） |
| `SUBDOMAIN_CREDENTIALS_DEV_KEY_FILE` | `~/.local/share/asset-workbench/subdomain.key` | 仅非 `production` 模式下自动持久化密钥路径 |
| `PROXY_ALLOW_PRIVATE_ENDPOINTS` | `false` | 是否允许手动导入私网、环回或链路本地代理地址（默认开启 SSRF 阻断） |
| `PROXY_INVENTORY_FILE` | `""` | 授权代理清单 JSON 文件路径（容器内挂载目标 `/run/proxy-inventory/authorized.json`） |
| `PROXY_INVENTORY_ADMIN_SOCKET` | `/run/asset-workbench/proxy-inventory-admin.sock` | `proxy-inventory-admin` UDS 通信路径 |
| `PROXY_INVENTORY_HOST_FILE` | `/etc/asset-workbench/authorized-proxies.json` | Compose 宿主机授权代理清单路径（以只读方式绑定挂载至 `proxy-inventory-admin`） |
| `PROXY_INVENTORY_RUN_DIR` | `/run/asset-workbench` | Compose 宿主机 UDS 运行时目录（需为 `0700` 且与管理员 UID/GID 匹配） |
| `PROXY_INVENTORY_ADMIN_UID` / `PROXY_INVENTORY_ADMIN_GID` | `0` / `0` | Compose 中 `proxy-inventory-admin` 容器进程运行时的 UID 与 GID |

### 企业股权穿透（Tianyancha）

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `TIANYANCHA_BASE_URL` | `https://capi.tianyancha.com` | 天眼查 API 基础地址 |
| `TIANYANCHA_MAX_PAGES` | `50` | 天眼查单层穿透分页最大拉取页数（`1–500`；当前运行期用于投资分页） |
| `TIANYANCHA_INVEST_BUDGET_PER_MINUTE` | `50` | 每代理出口投资接口每分钟规划请求配额（`1–60`） |
| `TIANYANCHA_INVEST_MAX_PER_MINUTE` | `60` | 每代理出口投资接口每分钟硬上限（`1–60`） |
| `TIANYANCHA_INVEST_QUOTA_RETRIES` | `3` | 兼容保留的重试上限（`1–10`；现仅约束非投资页 `EgressBanned` 换口与遗留配额提示，投资页走 `8` 轮 / `30 分钟` 页内退避） |
| `PROVIDER_REQUEST_CONCURRENCY` | `80` | 单个数据源实例总请求并发信号量上限（`1–128`） |
| `PROVIDER_PAGE_CONCURRENCY` | `12` | 同一家企业分页内并行抓取页数（`1–16`） |

### 工信部 ICP 采集、共享预算与自适应尾部收敛

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `MIIT_API_URL` | `http://127.0.0.1:16181` | YMICP 服务地址（`docker-compose.yml` 默认 `http://host.docker.internal:16181`；容器 overlay 为 `http://ymicp:16181`） |
| `ICP_PROXY_CONTROL_TOKEN` | `asset-workbench-local` | API / Worker / YMICP 内部鉴权共享令牌 |
| `ICP_PAGE_TIMEOUT_SECONDS` | `45.0` | 后端冷握手页面超时秒数（`10–90`；热页固定 `30s`，单企业活跃查询预算固定 `80s`） |
| `YMICP_QUERY_HARD_TIMEOUT_SECONDS` | `43` | YMICP 单页查询硬超时秒数（受 `ICP_PAGE_TIMEOUT_SECONDS - 2` 钳制） |
| `YMICP_WARMUP_HARD_TIMEOUT_SECONDS` | `40` | YMICP 单入口预热硬超时秒数（同样受 `ICP_PAGE_TIMEOUT_SECONDS - 2` 钳制） |
| `ICP_GLOBAL_MAX_INFLIGHT` | `0` | 全局最大在途 ICP 页面租约数（`0–256`；`0` 表示随健康可路由出口数自适应） |
| `ICP_CONCURRENCY` | `256` | 本地企业调度车道上限（`1–256`；不在 `settings.py` 中定义，由 `miit.py` 读取环境变量，未设置时继承非零 `ICP_GLOBAL_MAX_INFLIGHT` 或回退 `256`） |
| `ICP_PROXY_CONCURRENCY_PER_NODE` | `1` | 单代理本地会话车道上限（`1–8`；PostgreSQL 始终限制单出口单在途页面租约） |
| `ICP_PROXY_REQUEST_LIMIT` | `5` | 共享窗口内单入口连续放行请求次数（`1–50`） |
| `ICP_PROXY_REQUEST_GAP_SECONDS` | `1.0` | 单入口相邻请求间隔秒数（`0.05–10`；DB 共享物理完成最小间隔为 `0.4s`） |
| `ICP_BATCH_PAUSE_SECONDS` | `8.0` | 触发窗口阈值后的滑窗周期秒数（`0.5–120`） |
| `ICP_PROBE_ENABLED` | `true` | 是否在预热前执行 ICP 代理连通预检 |
| `ICP_PROBE_CONCURRENCY` | `20` | 代理预检并发数（`1–64`） |
| `ICP_PROBE_CONNECT_TIMEOUT_SECONDS` | `3.0` | 预检 TCP 握手超时秒数（`1–15`） |
| `ICP_PROBE_HTTP_TIMEOUT_SECONDS` | `8.0` | 预检 HTTP 访问 `beian.miit.gov.cn` 超时秒数（`1–60`） |
| `ICP_WARMUP_CONCURRENCY` | `8` | 流式并行预热出口并发数（`1–32`） |
| `ICP_WARMUP_TIMEOUT_SECONDS` | `45.0` | 单出口预热超时秒数（`5–300`） |
| `ICP_RUNTIME_ROUTE_REFRESH_SECONDS` | `30.0` | 运行期动态刷新可路由代理列表的间隔秒数（`1–300`） |
| `ICP_ROUTE_WAIT_TIMEOUT_SECONDS` | `120.0` | 等待可用/冷却完毕出口的独立超时秒数（`5–600`，不计入 `80s` 活跃预算） |
| `ICP_EGRESS_FAILURE_THRESHOLD` | `3` | 连续连接级硬失败置 `dead` 的阈值（`1–10`） |
| `ICP_EGRESS_PROBE_FIRST_SECONDS` | `60.0` | `dead` 出口首次自动探测间隔秒数（`10–600`，失败后指数退避） |
| `ICP_EGRESS_RECOVERY_SECONDS` | `600.0` | `dead` 出口恢复探测最大退避上限秒数（`30–3600`） |
| `ICP_EGRESS_SUCCESS_THRESHOLD` | `2` | 从 `suspect`/探测恢复至 `healthy` 所需连续成功次数（`1–5`） |
| `ICP_EGRESS_FAILURE_DECAY_SECONDS` | `300.0` | 连接级连续失败计数衰减归零窗口秒数（`30–3600`） |
| `ICP_LANE_ADAPTIVE` | `true` | 是否开启基于可避免 TTL 过期率的活跃车道自适应缩放 |
| `ICP_LANE_COLD_RATIO_HIGH` / `ICP_LANE_COLD_RATIO_LOW` | `0.30` / `0.10` | 触发车道缩容（`×0.8`）与扩容（`×1.25`）的阈值 |
| `ICP_LANE_ADJUST_INTERVAL_SECONDS` / `ICP_LANE_WINDOW` | `30.0` / `50` | 自适应评估周期秒数与滑动统计样本窗口大小 |
| `ICP_COMPANY_MAX_ATTEMPTS` | `2` | 主队列阶段单企业内联换口重试次数（`1–10`） |
| `ICP_COMPANY_RETRY_BACKOFF_SECONDS` | `0.5` | 单企业内联重试基线退避秒数（`0–60`） |
| `ICP_COMPANY_RETRY_ROUNDS` | `1` | 主队列完成后的自适应尾部收敛开关与基线轮次（`0–3`，`0` 为关闭） |
| `ICP_CONVERGENCE_MAX_ROUNDS` | `15` | 自适应尾部收敛最大总轮次（`1–50`） |
| `ICP_CONVERGENCE_ZERO_PROGRESS_ROUNDS` | `3` | 连续零进展轮次安全熔断阈值（`1–10`） |
| `ICP_CONVERGENCE_MAX_SECONDS` | `1800.0` | 尾部收敛阶段最大墙钟熔断秒数（`10–7200`） |
| `ICP_COOLDOWN_MAX_REQUEUES` | `3` | 单企业因出口冷却重入队上限（`0–10`） |
| `ICP_RATE_LIMIT_MAX_PAUSES` | `6` | 真实上游 429 冷却暂停触发退出的次数上限（`0–30`） |
| `ICP_CACHE_ENABLED` | `true` | 是否启用 PostgreSQL 企业精确全称 ICP 完整结果缓存 |
| `ICP_CACHE_TTL_HOURS` / `ICP_ZERO_CACHE_TTL_HOURS` | `24` / `6` | 有备案完整结果缓存小时数 / 合法零备案结果缓存小时数 |
| `ICP_TARGET_SECONDS` | `300` | 历史保留字段（当前版本未启用，无代码级校验边界） |

### 代理池探活与 Hunter 代理源

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `PROXY_DISABLE_AFTER_FAILURES` | `5` | 手动代理连续失败置 `dead` 隔离选路的阈值（`1–20`；不修改用户 `enabled` 开关） |
| `PROXY_MAX_LATENCY_MS` | `8000` | 代理测活可接受最大延迟毫秒数（`500–30000`） |
| `PROXY_PROBE_S1_TIMEOUT_SECONDS` / `PROXY_PROBE_S2_TIMEOUT_SECONDS` | `4.0` / `6.0` | 两阶段测活 Stage 1（`1–20s`）与 Stage 2（`1–30s`）超时 |
| `PROXY_PROBE_S1_RETRIES` | `1` | Stage 1 握手失败重试次数（`0–3`） |
| `PROXY_PROBE_STAGE1_MAX_CONCURRENCY` / `PROXY_PROBE_STAGE2_MAX_CONCURRENCY` | `40` / `16` | Stage 1（`1–64`）与 Stage 2（`1–32`）最大异步检测并发 |
| `PROXY_PROBE_TYC_CONCURRENCY` | `3` | 天眼查出口地域能力独立验证并发上限（`1–8`） |
| `PROXY_PROBE_DOMESTIC_FALLBACK` | `true` | 海外靶站不可达时是否启用国内工信部连通降级校验 |
| `PROXY_PROBE_DOMESTIC_TARGET_HOST` / `PROXY_PROBE_DOMESTIC_TARGET_PORT` | `beian.miit.gov.cn` / `443` | 国内连通验证目标主机与端口 |
| `MANUAL_TYC_RECHECK_SECONDS` / `MANUAL_TYC_RECHECK_JITTER_SECONDS` | `21600` / `1800` | 手动代理后台重验天眼查地域能力间隔与随机抖动秒数 |
| `HUNTER_EGRESS_MODE` | `proxy` | Hunter 代理采集源请求出口模式：`proxy`（走已验大陆代理）或 `direct`（直连） |
| `HUNTER_DAILY_MAX_POINTS` | `500` | Hunter 代理补池单日总点数预算上限（`10–5000`） |
| `HUNTER_SOURCE_DAILY_MAX_POINTS` | `0` | Hunter 作为代理来源自动调度刷新时的单日配额上限（`0–500`，默认 `0` 不自动消耗） |

---

## 界面与 API 概览

### 前端界面路由（Hash 路由）
- `#/overview`：总览工作台（快速发起扫描、全局汇总、活跃任务实时动态、代理池健康摘要）
- `#/tasks`：统一扫描任务中心（合并展示企业/ICP 与子域名任务，支持状态/类型筛选、分页、批量导出与删除；兼容 `#/dashboard`、`#/history`、`#/collection`、`#/subdomains`）
- `#/tasks/collection/{id}`：企业股权穿透与 ICP 备案采集详情（主体完整度核对、筛选导出、按主体发起 `retry-icp` 增量补查；兼容 `#/results/{id}`、`#/collection/{id}`）
- `#/tasks/subdomain/{id}`：子域名收集详情（SSE 增量更新、来源执行情况、DNS/HTTP 探活明细与全量导出；兼容 `#/subdomains/{id}`）
- `#/subdomain-sources`：子域名源目录与 Fernet 加密密钥配置（支持单源测活、批量测活与乐观锁版本更新）
- `#/proxies`：代理池管理主页面（手动节点导入/测活、持久代理池、公开渠道调度、Hunter 分片语法与调度策略；兼容 `#/proxy-settings`）
- `#/settings`：系统设置（浏览器深浅色主题、紧凑密度、配置快捷入口与只读健康状态）

### 后端核心 API

| 模块 | 主要路由 |
| --- | --- |
| **健康与总览** | `GET /api/health`、`GET /api/v1/overview` |
| **企业 / ICP 任务** | `POST /api/v1/collection-runs`、`GET /api/v1/collection-runs`、`GET /api/v1/collection-runs/{run_id}`、`GET .../progress`、`GET .../results`、`GET .../icp-companies`、`POST .../retry-icp`、`GET .../events`（SSE）、`POST .../cancel`、`DELETE ...`、`POST /api/v1/collection-runs/batch-delete`、`GET /api/v1/history`、`POST /api/v1/history/batch-delete`、`POST/GET /api/v1/queries...`、`GET /api/v1/icp-domain-runs` |
| **子域名任务与凭据中心** | `POST/GET /api/v1/subdomain-runs`、`GET /api/v1/subdomain-runs/{run_id}`、`GET .../progress`、`GET .../results`、`GET .../sources`、`GET .../events`（SSE）、`POST .../cancel`、`DELETE ...`、`GET/PATCH /api/v1/settings/subdomain-sources...`、`DELETE .../credentials`、`POST .../test`、`POST .../test-batch` |
| **系统设置与手动代理** | `GET /api/v1/settings`、`POST/PUT/DELETE /api/v1/settings/manual-proxies...`、`POST .../batch-import`、`POST .../batch-delete`、`POST .../{proxy_id}/toggle`、`POST .../{proxy_id}/test`、`PUT /api/v1/settings/subdomain-api` |
| **托管代理池、渠道与 Hunter** | `GET /api/v1/proxy-pool`、`PATCH/DELETE /api/v1/proxy-pool/{node_id}`、`POST /api/v1/proxy-pool/{node_id}/probe`、`POST /api/v1/proxy-pool/manual`、`POST /api/v1/proxy-pool/probe`、`POST .../cleanup`、`POST .../batch-delete`、`GET/POST/PUT/DELETE /api/v1/proxy-pool/queries...`、`POST .../run`、`GET /api/v1/proxy-pool/hunter/balance`、`GET/PUT /api/v1/proxy-pool/settings`、`GET/PATCH /api/v1/proxy-sources...`、`POST .../refresh-all`、`POST /api/v1/proxy-sources/{source_id}/refresh`、`GET /api/v1/proxy-source-runs...`、`GET /api/v1/proxy-pool/inventory`、`POST /api/v1/proxy-pool/sync`（仅限受保护 UDS 管理通道）、`POST /api/v1/proxy-sources/refresh-configured`（仅限受保护 UDS 管理通道） |

---

## 测试与验证

仓库内提供完全不依赖真实外部目标（Mock / 夹具模式）及隔离 `*_test` PostgreSQL 数据库两类回归验证：

```bash
# 1. 后端单元测试（使用 Mock I/O；未配置测试库时自动跳过数据库夹具用例）
python3 -m pytest backend/tests -q

# 2. 启用隔离本地测试库的完整回归（测试库名须以 _test 结尾，过程仅读写临时 schema）
WORKBENCH_TEST_DATABASE_URL=postgresql://localhost/workbench_test \
PROXY_SOURCES_TEST_DATABASE_URL=postgresql://localhost/proxy_test \
python3 -m pytest backend/tests -q

# 3. 前端单测、TypeScript 类型检查与生产构建
cd frontend
npm test
npx tsc --noEmit -p tsconfig.json
npm run build
```

离线基准与校验脚本（位于 [scripts/](scripts/) 与 [backend/tests/](backend/tests/)）：
- `scripts/benchmark_10x_replay.py`：集成采集 10x 吞吐回放基准
- `scripts/benchmark_subdomain_stream.py`：流式子域名引擎对照基准
- `scripts/benchmark_proxy_sources.py`：代理两级探活调度器离线仿真基准
- `scripts/verify_hunter_syntaxes.py`：Hunter 分片查询语法一致性校验
- `backend/tests/benchmark_runtime_routes.py`：运行时天眼查路线调度同图谱性能基准

---

## 相关文档与组件致谢

- [产品规格与结果口径 (`PRODUCT.md`)](PRODUCT.md)
- [界面设计系统 (`DESIGN.md`)](DESIGN.md)
- [系统架构、核心表与数据流 (`docs/ARCHITECTURE.md`)](docs/ARCHITECTURE.md)
- [运维部署、配置调优与排障手册 (`docs/OPERATIONS.md`)](docs/OPERATIONS.md)
- 运维专题：[裸进程部署 YMICP](docs/OPERATIONS.md#裸进程部署-ymicp) · [私有服务器部署](docs/OPERATIONS.md#私有服务器部署) · [服务端授权代理清单示例](docs/screenshots/proxy-inventory-admin.png) · [禁用公网同步状态示例](docs/screenshots/proxy-inventory-public-disabled.png)
- 性能与验证记录：[核心性能审计](docs/PERFORMANCE_AUDIT.md) · [10x 综合基准](docs/INTEGRATED_10X_BENCHMARK_20261207.md) · [10x 核心回放](docs/SPEED_10X_CORE_REPLAY_20261207.md) · [运行时路由基准说明](docs/RUNTIME_TYC_ROUTES_20261207.md) · [子域名引擎验证](docs/SUBDOMAIN_ENGINE_VALIDATION.md) · [已归档历史数据源调研记录](docs/其他数据源测试结果.md)
- 上游 ICP 解析基础组件：[HG-ha/ICP_Query (`third_party/ICP_Query`)](third_party/ICP_Query)（Tag `v0.7.6`）
