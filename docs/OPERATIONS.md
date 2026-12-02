# 运行与排障

> 最后更新：2026-10-16

## 本地重建

```bash
cd frontend
npm run build
cd ..
mkdir -p .frontend-dist-local
cp -R frontend/dist/. .frontend-dist-local/
docker build -f Dockerfile.local -t asset-workbench-api:latest .
docker build -f Dockerfile.ymicp -t asset-workbench-ymicp:latest .
docker compose -p asset-workbench -f docker-compose.yml -f docker-compose.local.yml up -d --no-build --force-recreate api worker ymicp
docker compose -p asset-workbench ps
curl http://127.0.0.1:8000/api/health
```

标准生产构建使用 `docker compose -p asset-workbench up -d --build`。当前只运行 postgres、ymicp、api、worker，不再启动 SeaMoon 网关或构建 Go 云函数二进制。若旧部署仍有网关容器，可在确认没有其他依赖后单独停止；已有云函数资源不自动删除。

YMICP 镜像会应用 `ymicp_jsl.py`、`ymicp_patched.py`、`query_routes_patched.py`、`batch_routes_patched.py`，并安装 quickjs / aiohttp-socks / asyncpg。API、worker 和 YMICP 必须使用同一 `DATABASE_URL`，控制令牌 `ICP_PROXY_CONTROL_TOKEN` 也须一致。本次升级需要重建 YMICP 容器以注入数据库配置；热更新脚本在旧容器缺少数据库配置时会改为 Compose 重建。

## 配置代理

在“基础配置 → 代理池配置”添加 `http://[用户:密码@]主机:端口`、`https://...` 或 `socks5://...` / `socks5h://...`。支持省略 HTTP 协议与 IPv6 主机。特殊字符请百分号编码，例如密码中的 `@` 用 `%40`。

批量导入支持每行一个 URL 的 TXT，或代理 URL 数组 / 含 proxies 数组的 JSON（支持 socks5 / proxy_url 等地址字段）。最多 1000 个，重复不改密码或状态，无效行单独报告；新增入口需检测。表格勾选后可批量删除，删除不清空历史限流额度。检测通过代理访问备案官网，正常 521 Cookie 验证页属于连通；不测出口 IP，不跳过 TLS 校验，真实 429 时暂停检测 / 查询并隔离返回 429 的入口，保留配置供冷却后复测；共享冷却拒绝不误停用其他入口。

Docker 内 `localhost` / `127.0.0.1` 是当前容器。宿主机代理使用 `host.docker.internal`，并确认代理监听地址允许容器访问。不要向日志、Git 或排障 SQL 输出密码、Cookie 或 Key。

只读检查节点：

```sql
SELECT id, scheme, host, port, enabled, status, latency_ms,
       failure_count, last_error, last_tested_at
FROM manual_proxy_nodes
ORDER BY created_at;
```

修改地址或认证后需重新检测。关闭节点后重新启用也需要检测；检测成功会启用该节点。

## Hunter 自动代理池

“基础配置 → 代理池配置”中的 Hunter 区使用 `subdomain_api_settings.hunter_key`（与子域名数据源共用），页面只显示 `****` 加后四位。拉取需要至少一个检测通过的国内出口代理；没有代理时会明确报错，不会直连 Hunter。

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

- 手动“立即拉取”只占用该语法租约，失败原因写回语法行的 `last_error`；自动任务每分钟检查一次，只有到达 `last_fetch_at + fetch_interval_seconds` 才拉取。
- `40204` 表示 Hunter 权益积分不足；请求本身不带 `start_time` / `end_time`，应使用每日免费积分。若仍频繁出现，确认 Key 的免费额度或降低页数。
- 批量拉取默认每条语法间隔 8 秒、多页之间也间隔 8 秒。Hunter 的 429 不消耗免费积分；内置语法在 `2026-12-02` 各验证一次，total 依次为 509 / 172 / 122 / 226 / 96 / 81 / 3。
- 单条语法第一页 `total` 超过 5000 会被拒绝并写“语法过宽，疑似未过滤代理特征”，不会入库。HTTP 代理必须用 `protocol.banner="HTTP/1.1 200 Connection established"` 过滤；`protocol=="http"` 单独使用会匹配普通网站。
- 探测复用备案官网检测：正常 521 Cookie 挑战页视为连通；遇到 429 写全局冷却并跳过剩余节点，不累加失败次数。`probing` 首次失败直接 dead；`active` 连续失败达到阈值才 dead。
- 清理只删除 `disabled_at` 超过 `cleanup_days` 的 dead 节点，不清理 `icp_egress_budgets` 历史。
- 如果 Hunter 返回 403，检查出口是否在国内；如果返回“没有可用代理”，先在手动代理区添加并检测一个国内出口。

验证内置语法时只拉 1 页 10 条，不写数据库：

```bash
HUNTER_API_KEY=... HUNTER_PROXY=http://user:pass@host:port \
  python3 scripts/verify_hunter_syntaxes.py --json
```

## 速度与连接问题

普通业务 HTTP 请求按节点轮询，复用每入口最多 8 条连接、60 秒 keepalive；连接失败的入口短暂冷却 15 秒，并在池内尝试其余节点。每个来源仍共享原有请求预算，429 进入来源冷却，不通过换代理硬绕过。

ICP 按 `proxy:节点UUID` 分别保持 5 页 / 8 秒、完成后至少 0.4 秒及单页租约，全局 40 在途。连续创宇盾拦截逐步冷却 8 / 16 / 24 / 32 秒起、每次增加 8 秒；成功清零连击，额度不重置。健康入口不额外叠加固定 3 秒或 1.6 秒等待，满额后只等剩余窗口。冷却返回后调度器立即改用其他就绪入口，避免等待耗尽页面超时。释放入口会主动唤醒等待任务；不会因另一个入口的长冷却固定休眠。TCP 连接保持复用，验证码认证沿用 20 秒期限、token 沿用上游期限，过期后在原入口预算内刷新。

`ICP_PROXY_CONCURRENCY_PER_NODE` 保持默认 1。多个入口可以并发，同入口增加本地槽位不会增加数据库额度。独立出口由用户确认；同出口只启用一个入口。所有副本共用数据库，企业来源不再被全局任务锁串行化。

如果仍慢：分别看成功入口数、WAF 频率、连续失败退避、来源搜索、冷认证及实际分页。官网连通不等于业务查询持续成功；不要用缓存命中当实时性能。完整失败列表见 worker 日志中的 `icp_company_failure`，按运行 ID 过滤。

业务 429 入口保持隔离；取消固定 30 分钟门槛，无明确 Retry-After 时按同一入口的实际受限次数冷却 8 / 16 / 24 / 32 秒并继续每次增加 8 秒。真实业务成功后重置连击；官网连通成功不重置业务受限次数。明确的上游 Retry-After 优先，入口和全局取较长冷却，保留全部请求历史与租约；不会自动轮换代理硬绕过 429。

## 共享预算排障

```sql
SELECT budget_key, cardinality(request_times) AS recorded_pages,
       cooldown_until, lease_id, lease_until
FROM icp_egress_budgets
ORDER BY budget_key;
```

迁移 040 撤销 039 的统一 3 秒完成间距及默认统一平滑，恢复健康入口的 5 次 / 8 秒滚动窗口和 0.4 秒完成间隔；不清空请求历史、租约或冷却。冷却恢复最多 2 轮；查看 `icp_task_pause` 的次数与恢复标记。验证码认证最多复用 5 次；刷新认证不重置页面或 HTTP 历史。

迁移 038 将限流补到每次上游 HTTP，包含认证与 JS 验证。定位 429 查看 `icp_rate_limit_detail` 的原始脱敏业务消息，以及 `icp_page_result` / `icp_page_fetch` 的 `page_kind`（cold/warm）、认证年龄、uses、续期标记和 `icp_http_request` 的实际请求时间；入口预热看 `icp_warmup_summary` / `icp_warmup_entry`。日志不记录认证 Cookie、token 或代理密码。全量复测前确认共享冷却为零，运行中持续保存日志，完成后再重建 worker，避免丢失诊断。

### 验证冷页 / 热页耗时（短期预热与续期）

1. 重建并重启 `ymicp`、`api`、`worker`，确认三者共用同一 `DATABASE_URL` 与 `ICP_PROXY_CONTROL_TOKEN`。
2. 清空目标企业的完整缓存后发起一次授权范围内的小批量实时查询。
3. 在 ymicp / worker 日志中对比：预热后首查或同会话续页应为 `page_kind=warm` 且耗时接近热页量级；冷握手（未预热或认证刚过期）为 `page_kind=cold`，可接近冷页超时上限。
4. 确认预热与续期请求出现在同一入口的 `icp_http_request` / 预算历史中，且未绕过共享限流；上游业务 429 时不要把较短 partial 耗时当作吞吐提升。

当前预算行为 `proxy:节点UUID`，global 保存 429 冷却，历史 IP 行不再领取。迁移 035 / 036 / 037 / 038 / 039 / 040 / 041 / 042 / 043 / 044 必须在新代码前应用；不删除、清零预算来规避限速。

在途租约默认 120 秒，20 秒续租。进程死亡后等待租约自然过期，旧持有者无法释放新租约；浏览器断线时仍执行的请求继续持有租约。数据库不可用时明确失败，检查 DATABASE_URL、迁移 033～044 与数据库连接。

不再复核出口或访问回显服务。若代理可访问百度但检测失败，按工信部目标的 TLS、连接和响应排障；百度可达不能证明工信部可达。

YMICP 原生 `/create/task` 批量执行入口已停用，防止绕过共享预算；工作台的多任务与批量采集继续通过受控查询入口执行，YMICP 历史读取保留。

工信部检测遇到 429 同样写入共享冷却，检测全部停止调度新入口。

## 日志与任务

```bash
docker compose -p asset-workbench logs --tail 200 api worker ymicp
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

子域名普通可选来源失败只记提示；确认分页缺口或 DNS 持续暂时失败时标记部分成功。HTTP 探测与 DNS 发现分队列，慢网站不应阻塞已解析结果入库。

若错误包含 `DNS 超时或暂时失败` / `Temporary failure in name resolution`，先检查 worker 的系统解析器与 Docker DNS 转发。泛解析检测中的随机 `of-...` 名称用于识别泛解析，其暂时失败不等于目标没有子域名。该异常只暂停对应根域名并记为 `[结果不完整]`，不会取消其余根域名；已取消、未完成的根域名不计入已处理数。旧版本已中断的历史任务保留原结果，修复不会把它改成查询成功，需按授权范围重新发起查询。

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

以下示例使用 `/opt/asset-workbench`，将 `user@your-server` 替换为实际 SSH 用户和地址。服务器需安装 Docker 与 Docker Compose v2。API 默认只监听 `127.0.0.1:8000`，YMICP 只监听 `127.0.0.1:16181`，不会占用公网 80 / 443。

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
docker compose -p asset-workbench -f docker-compose.yml -f docker-compose.server.yml up -d --build
```

随机生成步骤只用于首次部署。已有 PostgreSQL 数据卷时，修改 `.env` 不会同步修改库内密码；升级应保留现有凭据。API、worker、YMICP 的内部令牌必须一致。

在本机建立 SSH 隧道，随后打开 `http://127.0.0.1:18000`：

```bash
ssh -NT -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 \
  -L 127.0.0.1:18000:127.0.0.1:8000 user@your-server
```

### 镜像仓库不可达时

可在能构建镜像的机器上按“本地重建”生成 API / worker 与 YMICP 镜像，再经 SSH 传输。先核对镜像架构与服务器 CPU 架构；以下命令不会自动转换架构。

```bash
docker image inspect asset-workbench-api:latest asset-workbench-ymicp:latest postgres:16-alpine \
  --format '{{.RepoTags}} {{.Architecture}}'
ssh user@your-server 'uname -m'
docker save asset-workbench-api:latest asset-workbench-ymicp:latest postgres:16-alpine \
  | gzip | ssh user@your-server 'gzip -d | docker load'
```

服务器使用同一套代码与 `.env`，只加载已有镜像：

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

```bash
cd /opt/asset-workbench
docker compose -p asset-workbench -f docker-compose.yml -f docker-compose.server.yml ps
curl -fsS http://127.0.0.1:8000/api/health
```

检查服务健康、静态资源、只读结果接口、端口绑定和迁移数量即可，不需要为了部署验证再发起完整第三方查询。`.env` 和备份保持 600 权限；不要把后台没有账号保护的接口直接暴露到公网。
