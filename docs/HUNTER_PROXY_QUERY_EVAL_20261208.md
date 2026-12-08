# Hunter 代理语句实测与每日刷新落地报告

- 日期：2026-12-08（CST）
- 历史环境：旧机 `182.92.155.222`（已永久失联；仅保留历史事实，不再提供依赖该机的步骤）。
- 当前部署：新机 `59.110.41.5` 部署中，Hunter 配置由协调者另行注入；本文其余步骤为通用模板，不依赖旧机。
- 当前状态：**历史落地记录**。旧机已按 A 方案落地并完成首轮真实刷新；本次只改 env/DB 并重建 api/worker，未发布任何代码；镜像为 PR40 `2df8353e11ee`（revision `2d28125a`）。**本 PR 只提交文档，不部署、不改运行代码。**
- 历史落地镜像：api/worker = `asset-workbench-api:latest` / `asset-workbench-api:release-2d28125a`，ID `2df8353e11ee`（PR40，2026-12-08 11:46 CST 启动）。
- 发布锁：`/run/lock/asset-workbench-deploy.lock`。正式窗口 `2026-12-08T03:57:45Z` 取得 flock，`2026-12-08T04:00:25Z` 释放；锁文件 inode 保留，未 unlink。首次预检 `03:57:28Z` 因瞬时 `maximilianfeix` 运行 `blockers=1` 中止并释放，随即重试成功。

## 生效配置快照

| 项 | 值 |
|---|---|
| `HUNTER_SOURCE_DAILY_MAX_POINTS` | **100**（生效值；目标 500 待 `le=500` 镜像发布后下一窗口再改） |
| 语句 | **8 条 enabled**，`page_size=10`；E1、低端口 2 页，其余 6 条 1 页；其余全部 disabled |
| `hunter` 源 | `enabled=true`, `refresh_seconds=86400` |
| 探测/刷新 | `probe_interval_seconds=600`, `fetch_interval_seconds=86400` |
| 首轮刷新 | 拉取 80、去重 72、新增 0、扣 2 分、新增 tyc 0 |
| 池内 `tyc_ok` | **10** 个 |
| 下次刷新 | `2026-12-09T04:00:18Z` |
| 发布锁 | 正式窗口 `03:57:45Z`–`04:00:25Z`；首次预检 `03:57:28Z` 因瞬时任务 `blockers=1` 中止 |
| postgres 偏差 | `03:57:48Z` 被 `up -d`（漏 `--no-deps`）一并 recreate；`RestartCount=0`，迁移 55、数据完好 |

## 0. 结论先行

1. **有效语句只有“电信 + SOCKS5”少数切片**。直接测到 8 个 `tyc_ok` 命中；去重后 6 个是池内新节点，2 个与手动池重复；另有 1 个节点当次 TYC 超时、之后后台复检转为 `tyc_ok=true`。最终池内 `hunter` 来源现有 19 个节点，其中 10 个 `tyc_ok=true`（1 个是测试前已有，9 个是本次新增，含 1 个延迟成功、2 个手动池重复）。
2. **联通、移动、HTTP CONNECT、SOCKS4、按省份低端口切片、全 ISP 低端口、`ip.asn` 全部不合格**：
   - 联通 10 省 + 移动 6 省：0 tyc；
   - HTTP CONNECT 6 省 + 全国低端口 + 联通/移动/常用口均 0 tyc；E4 电信长尾首测被 Hunter 403 拒绝（未计费、未完成），不计入 tyc 结论；
   - 10 个未覆盖电信省份（云南、贵州、山西、甘肃、新疆、海南、天津、内蒙古、吉林、黑龙江）：0 tyc；
   - `ip.asn` 不是 Hunter 支持的关键词，返回 400 且不计费；
   - SOCKS4 在产品的 `admit_business` 中直接跳过 TYC，结构上不可能产出 `tyc_ok`。
3. **最终推荐 8 条语句**：E1 电信长尾（2 页）、电信端口<5000（2 页）、湖北、湖南、陕西、江苏、云 ISP 排除高位端口、HTTP 常用口 1/3（仅协议覆盖）。按实测总量估算 **80 分/天，最坏 100 分/天**；当前生效 `HUNTER_SOURCE_DAILY_MAX_POINTS=100`，下一次自动刷新为 `2026-12-09T04:00:18Z`。
4. **代码硬上限**：`app/settings.py` 的 `hunter_source_daily_max_points = Field(default=0, ge=0, le=100)`。设 500 会让 api/worker 启动时 Pydantic 校验失败；本次按协调者裁决用 **100**，零代码改动。以后若要 >100/天，需要改 `le` 并发布新镜像。
5. **本次累计花费 620 分**：测试 618 + 首轮刷新 2。开始 `500 免费 + 2924 权益 = 3424`，结束 `500 免费 + 2304 权益 = 2804`；免费 500 **一分未动**，620 分全部从权益分扣除。生产每日账本为 `remaining=498, spent=2, confirmed_spent=2`；测试账本独立为 `confirmed=618 / spent=638 / remaining=1362`。

## 1. 预算与余额记账

测试使用独立账本 scope（`eval-20261208`），不占用生产每日 500 分额度；生产账本 `hunter:<keyhash>` 的 `2026-12-08` 行仍为 `remaining=500, spent=0, confirmed_spent=0`。

| 项目 | 值 |
|---|---:|
| 测试开始余额 | 500 免费 + 2924 权益 = 3424 |
| 测试结束余额（测试阶段） | 500 免费 + 2306 权益 = 2806 |
| 测试阶段实际花费（余额差） | **618** |
| 首轮真实刷新后余额 | 500 免费 + 2304 权益 = 2804 |
| 测试 + 首轮刷新累计花费 | **620** |
| 测试账本 confirmed_spent | 618 |
| 测试账本 reserved / spent / remaining | 1000 / 638 / 1362（保守账本，含 20 分未结算占用） |
| 授权测试预算 | 2000 |
| 剩余授权测试预算 | 1382（按实际 618 计；首轮刷新 2 分走生产账本） |
| 未知收费请求 | 0（`consume_quota` 均可读） |

**免费 500 未被消耗的依据**：每次调用 `userInfo` 前后都记录 `rest_free_point` / `rest_equity_point`；全程 `rest_free_point` 恒为 500、`day_free_point` 恒为 500，`rest_equity_point` 从 2924 降到 2306，差值正好 618。不是“用免费额度”，而是全部从权益分扣。

计费实测：Hunter 本次按**返回记录数**扣点，1 分/条；`total=0` 仍扣 1 分；返回 3 条扣 3 分、返回 2 条扣 2 分、返回 10 条扣 10 分。预算仍按“每页最多 10 分”保守估算。

## 2. 测试方法

- 每条 1 页、`page_size=10`（E1 基线首测用了已有行的 20，随后按 10 复测；计入成本）。
- 每次调用 `userInfo` 记录余额前后差；同时读取 Hunter `consume_quota` 做交叉核对；不打印 key。
- 复用生产 `HunterProxyPoolService` 的搜索、去重、入库、两级探测、ICP 与天眼查校验路径；仅在测试进程内把 `admit_business` 的 TYC 失败改为“记录失败后继续”，避免单个 TYC 超时中断整批，仍使用真实 `verify_tianyancha` 请求。
- 测试账本使用独立 scope，不触碰生产每日账本；测试语句全部 `enabled=false`。
- 未修改产品代码；未重启容器；未改免费源 `maximilianfeix` 的行为。

## 3. 分阶段产出

| 阶段 | 语句数 | 扣点 | 返回记录 | 新增节点 | 直接 tyc_ok 命中 | 结论 |
|---|---:|---:|---:|---:|---:|---|
| S0 基线（E1，page_size=20） | 1 | 20 | 20 | 3 | 2 | E1 首测强正向 |
| S1 现有 8 条 + 格式探针 8 条 | 16 | 66 | 83 | 1 | 0 | 现有语句首屏大多已饱和；`ip.asn` 不支持；SOCKS4 过宽 |
| S2a 省份/端口/云 ISP/SOCKS4 | 23 | 201 | 190 | 13 | 6 | 湖北/湖南/陕西/低端口/云 ISP 正向 |
| S2b 联通/移动/HTTP/城市/低端口 | 35 | 217 | 214 | 1 | 0 | 全线 0 tyc |
| S2c1 定向低端口/宁波/西安/云南/贵州 | 8 | 53 | 53 | 0 | 0 | 0 tyc |
| S2c2 全 ISP 低端口/武汉/长沙 | 5 | 44 | 44 | 0 | 0 | 0 tyc |
| S3 未覆盖电信省份（10 省） | 8 条语句/10 省 | 17 | 15 | 0 | 0 | 全部 0 tyc；未触发加测 |
| **合计** | **96 次调用** | **618** | **619** | **18** | **8** | 6 个新唯一节点直接命中 + 1 个延迟成功 |

S3 的 10 省逐省数据：

| 省份 | total | 返回 | tyc_ok | 扣点 | 结论 |
|---|---:|---:|---:|---:|---|
| 云南 | 5 | 5 | 0 | 5 | 淘汰 |
| 贵州 | 14 | 10 | 0 | 10 | 淘汰 |
| 山西 | 1 | 1 | 0 | 1 | 淘汰 |
| 甘肃 | 2 | 2 | 0 | 2 | 淘汰 |
| 新疆 | 0 | 0 | 0 | 1 | 淘汰（0 条仍扣 1） |
| 海南 | 0 | 0 | 0 | 1 | 淘汰（0 条仍扣 1） |
| 天津 | 5 | 5 | 0 | 5 | 淘汰 |
| 内蒙古 | 3 | 3 | 0 | 3 | 淘汰 |
| 吉林 | 3 | 3 | 0 | 3 | 淘汰；PR40 重启时首跑已扣，重跑 0 条新探测 |
| 黑龙江 | 1 | 1 | 0 | 1 | 淘汰；同上 |
| **合计** |  |  | **0** | **32** | 8 条语句预算 100，未用机动 50 |

## 4. 正向语句与每分产出

| 语句 | total | 返回 | 新增 | stage1通过/检测 | global_ok | 直接 tyc_ok | 扣点 | tyc/分 | 新增/分 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| SOCKS5 精准 长尾 中国电信（E1） | 184 | 30 | 3 | 6/20 | 3 | 2 | 20 | 0.100 | 0.150 |
| SOCKS5 电信 端口<5000 | 11 | 10 | 2 | 2/7 | 2 | 2 | 10 | 0.200 | 0.200 |
| SOCKS5 电信 湖北 | 27 | 10 | 1 | 1/10 | 1 | 1 | 10 | 0.100 | 0.100 |
| SOCKS5 电信 湖南 | 28 | 10 | 2 | 2/10 | 2 | 1 | 10 | 0.100 | 0.200 |
| SOCKS5 电信 陕西 | 7 | 7 | 1 | 1/7 | 1 | 1 | 7 | 0.143 | 0.143 |
| SOCKS5 云 ISP 排除 高位端口 | 211 | 10 | 1 | 1/10 | 1 | 1 | 10 | 0.100 | 0.100 |
| SOCKS5 电信 江苏 | 55 | 10 | 1 | 1/10 | 1 | 0 | 10 | 0（延迟 0.100） | 0.100 |
| HTTP CONNECT 精准 常用口 1/3 | 2 | 2 | 0 | 1/2 | 0 | 0 | 2 | 0 | 0 |

直接命中的唯一新节点：
- `socks5://113.86.34.143:1032`（E1，广东深圳，AS4134，latency 4089ms）
- `socks5://113.245.244.238:1080`（湖南，latency 2765ms）
- `socks5://103.236.89.123:4450`（陕西，latency 3112ms）
- `socks5://114.66.41.130:189`（低端口，latency 2117ms）
- `socks5://114.66.41.94:189`（低端口，latency 3725ms）
- `socks5://219.78.61.22:11000`（云 ISP 排除，latency 2081ms）
- 延迟成功：`socks5://121.231.95.127:1080`（江苏，首测 TYC Timeout，之后后台复检 true）
- 与手动池重复：`socks5://211.161.227.227:8881`、`socks5://111.170.34.169:54321`

## 5. 淘汰结论（明确原因）

| 类别 | 结果 | 原因 / 结论 |
|---|---|---|
| 联通（10 省，8+2 组） | 0 tyc | 首屏协议可达率低，全部候选 stage1 失败或 tyc 0；淘汰 |
| 移动（6 省） | 0 tyc | 同上；淘汰 |
| HTTP CONNECT（6 省 + 全国低端口 + 联通/移动/常用口） | 0 tyc | total 多为 0–67，少量返回也全部 stage1/global/tyc 失败；E4 电信长尾首测 403 未完成（未计费），不计入 tyc 结论；淘汰。仅保留 `常用口 1/3` 作为 2 分/天协议覆盖，不期望 tyc |
| SOCKS4 | 0 tyc（结构性） | `admit_business` 对 socks4 直接 return，不授予 ICP/TYC；且 CN 无 banner 的 total=113685，窄口仍 >5000；淘汰，不纳入最终集 |
| `ip.asn` / 云厂商 ASN | 400 不支持 | Hunter 返回“错误的关键词：ip.asn”，不计费；改用 `ip.isp` 排除云厂商，保留 1 条正向 |
| 省级低端口（广东/江苏/浙江/安徽/湖北/湖南） | 0 tyc | `ip.port` 1024–4999 切片把可用的 189 端口农场排除；淘汰该切片 |
| 全 ISP 低端口 1421 总 / 1024–4999 1417 总 | 0 tyc | 首屏被普通站点/不可用候选占满；淘汰 |
| 单端口聚合（189、<1024、port_count<3） | 0 tyc | 首屏已饱和或候选不可用；不单独使用 |
| 城市（深圳/广州/杭州/南京/宁波/西安/武汉/长沙） | 0 tyc | 首屏无新可用出口；淘汰 |
| 10 个未覆盖电信省份 | 0 tyc | 全部淘汰；不再追加 |
| 省后缀 `江西省` / 市后缀 `南昌市` | total 与无后缀相同 | Hunter 对两种写法等价；统一用无后缀 |

## 6. 最终语句集（已启用）

全部 `enabled=true` 的目标行；其余全部 `enabled=false`。`page_size=10`，`pages` 如下。`last_run_at` 会在落地 SQL 中重置为 NULL，确保第一次刷新不被 `query_not_due` 跳过。

| # | 语句 / label | ID | page_size | pages | 实测 total | 直接 tyc | 预计每天扣点 |
|---:|---|---|---:|---:|---:|---:|---:|
| 1 | SOCKS5 精准 长尾 中国电信 | `39e29d60-e018-4fb6-900d-079ab39100ae` | 10 | **2** | 184 | 2 | 20 |
| 2 | SOCKS5 电信 端口<5000 | `819b38ff-49dc-4008-9ae1-224e248ab7ea` | 10 | **2** | 11 | 2 | 11 |
| 3 | SOCKS5 电信 湖北 | `ca83ca22-045a-45bf-8366-62c1877d033b` | 10 | 1 | 27 | 1 | 10 |
| 4 | SOCKS5 电信 湖南 | `241db506-ac8b-4e77-b140-c16918a272ed` | 10 | 1 | 28 | 1 | 10 |
| 5 | SOCKS5 电信 陕西 | `40c6b69b-1899-4c25-9ddb-f93f4263505c` | 10 | 1 | 7 | 1 | 7 |
| 6 | SOCKS5 电信 江苏 | `9e0b7f82-9c33-4627-86bb-dadb843daaff` | 10 | 1 | 55 | 0（延迟 1） | 10 |
| 7 | SOCKS5 云ISP排除 高位端口 | `e3325f92-1540-4742-9167-a4e8383daf22` | 10 | 1 | 211 | 1 | 10 |
| 8 | HTTP CONNECT 精准 常用口 1/3 | `64bca27d-4295-4379-9b8c-1ec929caf053` | 10 | 1 | 2 | 0 | 2 |

**预计每日扣点：80 分**（按实测 total/首屏记录数）；如果所有语句都返回满 10 条，最坏 100 分/天。`HUNTER_SOURCE_DAILY_MAX_POINTS=100` 足够覆盖，`HUNTER_DAILY_MAX_POINTS=500` 不动。

> 覆盖说明：原任务建议覆盖 socks5 与 http、运营商分散；实测联通/移动全部 0 tyc，HTTP 全部 0 tyc。最终以电信 SOCKS5 为主，仅保留 1 条 HTTP 作协议覆盖；若严格只看 tyc，可把第 8 条关掉，日预算降到 78。

## 7. 配置 diff（已执行）

### 7.1 落地前基线

| 项 | 当前值 |
|---|---|
| `proxy_sources.hunter` | `enabled=false`, `refresh_seconds=86400`, `next_due_at=2026-12-07T05:52:19Z`, `last_error=''` |
| `proxy_pool_settings` | `fetch_interval_seconds=86400`, `probe_interval_seconds=21600` |
| `hunter_proxy_queries` | 全部 `enabled=false`（测试后仍保持） |
| `.env` | 无 `HUNTER_SOURCE_DAILY_MAX_POINTS`；`HUNTER_DAILY_MAX_POINTS` 未显式写，compose 默认 500 |
| `docker-compose.yml` | api/worker 有 `HUNTER_DAILY_MAX_POINTS: ${HUNTER_DAILY_MAX_POINTS:-500}`；无 source daily 开关 |
| api/worker 镜像 | `2df8353e11ee`（`asset-workbench-api:latest` / `release-2d28125a`） |

### 7.2 env / compose 变更

`.env` 追加一行（不打印其它密钥）：

```dotenv
HUNTER_SOURCE_DAILY_MAX_POINTS=100
```

`docker-compose.yml` 在 **api** 与 **worker** 的 `HUNTER_DAILY_MAX_POINTS` 行后各加一行（ymicp 不加）：

```yaml
      HUNTER_SOURCE_DAILY_MAX_POINTS: ${HUNTER_SOURCE_DAILY_MAX_POINTS:-100}
```

说明：部署环境的 compose overlay 若已通过 `env_file: [.env]` 注入 `.env`，只改 `.env` 也能生效；仍同步基础 compose 是为了基础 compose 一致。`HUNTER_DAILY_MAX_POINTS=500` 保持 compose 默认，不新增、不改。

### 7.3 DB 变更

执行 `final_activate.sql`（本报告同目录的 `.sql` 文件，或按下面清单）：

```sql
BEGIN;
UPDATE hunter_proxy_queries SET enabled=FALSE, page_size=10, pages=1;
UPDATE hunter_proxy_queries SET enabled=TRUE, page_size=10, pages=2,
       running_at=NULL, last_run_at=NULL, last_error=''
 WHERE id IN ('39e29d60-e018-4fb6-900d-079ab39100ae',
              '819b38ff-49dc-4008-9ae1-224e248ab7ea');
UPDATE hunter_proxy_queries SET enabled=TRUE, page_size=10, pages=1,
       running_at=NULL, last_run_at=NULL, last_error='',
       label=CASE id
         WHEN 'ca83ca22-045a-45bf-8366-62c1877d033b' THEN 'SOCKS5 电信 湖北'
         WHEN '241db506-ac8b-4e77-b140-c16918a272ed' THEN 'SOCKS5 电信 湖南'
         WHEN '40c6b69b-1899-4c25-9ddb-f93f4263505c' THEN 'SOCKS5 电信 陕西'
         WHEN '9e0b7f82-9c33-4627-86bb-dadb843daaff' THEN 'SOCKS5 电信 江苏'
         WHEN 'e3325f92-1540-4742-9167-a4e8383daf22' THEN 'SOCKS5 云ISP排除 高位端口'
         WHEN '819b38ff-49dc-4008-9ae1-224e248ab7ea' THEN 'SOCKS5 电信 端口<5000'
         ELSE label END
 WHERE id IN ('ca83ca22-045a-45bf-8366-62c1877d033b',
              '241db506-ac8b-4e77-b140-c16918a272ed',
              '40c6b69b-1899-4c25-9ddb-f93f4263505c',
              '9e0b7f82-9c33-4627-86bb-dadb843daaff',
              'e3325f92-1540-4742-9167-a4e8383daf22',
              '64bca27d-4295-4379-9b8c-1ec929caf053');
UPDATE hunter_proxy_queries SET pages=2 WHERE id='819b38ff-49dc-4008-9ae1-224e248ab7ea';
UPDATE hunter_proxy_queries SET label='SOCKS5 电信 端口<5000' WHERE id='819b38ff-49dc-4008-9ae1-224e248ab7ea';
UPDATE proxy_sources SET enabled=TRUE, refresh_seconds=86400, next_due_at=now(), last_error=''
 WHERE id='hunter';
UPDATE proxy_pool_settings SET probe_interval_seconds=600, fetch_interval_seconds=86400, updated_at=now()
 WHERE id=1;
COMMIT;
```

关键点：`last_run_at=NULL` 是必须的，否则测试刚跑过的语句会被 `fetch_enabled_queries` 按 86400 秒判为 `query_not_due`，第一次刷新会空跑。

## 8. 通用落地步骤（不依赖旧机）

> 历史落地发生在旧机 182（已永久失联）。本节是通用模板：`APP_DIR`、`COMPOSE_FILES`、`API_PORT`、`EVIDENCE_DIR` 由当前部署环境提供；新机 59.110.41.5 的配置由协调者另行注入。不要尝试访问旧机，也不要把旧机的 overlay 文件名/路径当成新机前置条件。

### 8.1 抢同一把 flock

```bash
APP_DIR=${APP_DIR:?set to the application checkout}
LOCK=/run/lock/asset-workbench-deploy.lock
exec 9>>"$LOCK"
if ! flock -n 9; then echo "LOCK_BUSY: 等待另一条发布线释放"; exit 1; fi
date -u +"LOCK_ACQUIRED_AT=%FT%TZ"
```

锁文件 inode 必须保留；不要 unlink 或用新文件替换。释放时记录 UTC 时间。

### 8.2 预检（任何一项不满足就释放锁并停止）

```bash
COMPOSE_FILES=${COMPOSE_FILES:?set to the compose -f flags for this host}
COMPOSE=(docker compose -p asset-workbench $COMPOSE_FILES)
API_PORT=${API_PORT:-8001}
EVIDENCE_DIR=${EVIDENCE_DIR:-$APP_DIR/.hunter-rollout-evidence}
DB_SERVICE=${DB_SERVICE:-postgres}
DB_USER=${DB_USER:-workbench}
DB_NAME=${DB_NAME:-workbench}
cd "$APP_DIR"
"${COMPOSE[@]}" ps
"${COMPOSE[@]}" exec -T "$DB_SERVICE" psql -U "$DB_USER" -d "$DB_NAME" -Atc "
SELECT 'collection', count(*) FROM collection_runs WHERE status IN ('queued','running')
UNION ALL SELECT 'subdomain', count(*) FROM subdomain_runs WHERE status IN ('queued','running')
UNION ALL SELECT 'proxy_source', count(*) FROM proxy_source_runs WHERE status IN ('queued','running')
UNION ALL SELECT 'probe_lease', count(*) FROM proxy_pool_nodes WHERE probe_lease_until > now()
UNION ALL SELECT 'hunter_running', count(*) FROM proxy_sources WHERE id='hunter' AND running_run_id IS NOT NULL;"
```

期望全部 0。记录镜像/配置快照，写入当前部署环境的 `$EVIDENCE_DIR`；不要再引用旧机 `/root/...` 的证据目录。

### 8.3 env / compose 变更

```bash
# 新机若由协调者注入 Hunter 配置，本节跳过；保留作复核/手动补配置模板。
grep -q '^HUNTER_SOURCE_DAILY_MAX_POINTS=' "$APP_DIR/.env" \
  || echo 'HUNTER_SOURCE_DAILY_MAX_POINTS=100' >> "$APP_DIR/.env"
```

在基础 compose 的 **api** 与 **worker** 的 `HUNTER_DAILY_MAX_POINTS` 行后各加一行（ymicp 不加）：

```yaml
      HUNTER_SOURCE_DAILY_MAX_POINTS: ${HUNTER_SOURCE_DAILY_MAX_POINTS:-100}
```

已通过 `env_file: [.env]` 注入的环境，只改 `.env` 也能生效；同步基础 compose 是为了基础 compose 也一致。

### 8.4 应用 DB + 重建 api/worker

```bash
"${COMPOSE[@]}" exec -T "$DB_SERVICE" psql -U "$DB_USER" -d "$DB_NAME" -v ON_ERROR_STOP=1 \
  < "$APP_DIR/docs/HUNTER_PROXY_QUERY_EVAL_20261208.sql"
"${COMPOSE[@]}" up -d --no-deps --no-build api worker
```

只重建 `api` / `worker`，必须加 `--no-deps`。**不要**重启 `postgres`、`ymicp`、`proxy-inventory-admin`、nginx 或其它服务。旧机历史窗口曾因漏加 `--no-deps` 顺带重建 postgres；不要重犯。

### 8.5 验证

```bash
curl -fsS "http://127.0.0.1:${API_PORT}/api/health"
"${COMPOSE[@]}" exec -T api python -c "from app.settings import settings; print(settings.hunter_source_daily_max_points, settings.hunter_daily_max_points)"
curl -fsS "http://127.0.0.1:${API_PORT}/api/v1/proxy-sources"
curl -fsS "http://127.0.0.1:${API_PORT}/api/v1/proxy-pool/settings"
"${COMPOSE[@]}" logs --tail=200 worker | grep -Ei "hunter|error|traceback|自动" || true
```

期望：`/api/health` 为 `{"status":"ok"}`；settings 输出 `100 500`；`proxy-sources` 中 `hunter.enabled=true`、`refresh_seconds=86400`；`proxy-pool/settings` 中 `probe_interval_seconds=600`、`fetch_interval_seconds=86400`；worker 日志无“未配置开关 / automatic_budget_disabled / Traceback”。

### 8.6 第一次刷新

`AUTO_TICK_SECONDS=60`，落地后下一次 tick 会因 `next_due_at=now()` 入队。轮询 SQL 见 11.3；记录拉取/新增/扣点/tyc 命中。预计首次 80 分左右，最坏 100。

## 9. 一页回滚清单

回滚必须与发布使用**同一把 flock**（`/run/lock/asset-workbench-deploy.lock`，保留 inode），并且不依赖旧机。

1. 先 `flock -n` 取得同一把锁；拿不到就等。
2. env 改成 `HUNTER_SOURCE_DAILY_MAX_POINTS=0`（或删除该行，默认 0）；`HUNTER_DAILY_MAX_POINTS=500` 不动。
3. 执行 `HUNTER_PROXY_QUERY_EVAL_20261208.rollback.sql`：8 条最终语句 `enabled=false`（其实全部语句都会 disabled）、`proxy_sources.hunter.enabled=false`、`proxy_pool_settings.probe_interval_seconds=21600`、`fetch_interval_seconds` 保持 86400。
4. 只重建 api/worker：`docker compose ... up -d --no-deps --no-build api worker`；不要碰 postgres / ymicp / proxy-inventory-admin。
5. 验证 `/api/health`、`enabled_queries=0`、`hunter.enabled=false`、`probe_interval_seconds=21600`；记录回滚开始/结束 UTC。
6. 释放 flock 并记录 UTC。

## 10. 风险与后续

1. **代码上限**：`hunter_source_daily_max_points` 的 `le=100` 是硬上限。若以后要 >100/天，需要最小 PR 改 `settings.py` 并发镜像；本次不做。
2. **测试账本**：`hunter_daily_budgets` 保留 `eval-20261208` scope（confirmed 618 / spent 638 / remaining 1362），不删除、不清零；生产 scope 500/0 独立。
3. **测试污染**：测试向 `proxy_pool_nodes` 新增 18 个节点、写入墓碑和评测语句；未删除既有节点、未改免费源、未清账本。若需要清理评测语句，可在窗口后只删除 `EVAL %` 且 disabled 的行，但建议保留审计。
4. **HTTP 第 8 条**：只作协议覆盖，0 tyc；若严格 tyc 导向可关掉，日预算 78。
5. **SOCKS4**：产品逻辑不会授予 tyc，不建议再花分测 SOCKS4。
6. **`ip.asn`**：Hunter API 不支持；以后不要再用该字段。云厂商排除用 `ip.isp`。

## 11. 实际执行结果（2026-12-08 03:57–04:00 UTC）

### 11.1 锁、镜像与窗口

| 项 | 值 |
|---|---|
| 首次预检 | `2026-12-08T03:57:28Z` 取得锁；`blockers=1`（瞬时 `maximilianfeix` 运行），中止并释放 |
| 正式窗口 | 取得 flock `2026-12-08T03:57:45Z`；释放 `2026-12-08T04:00:25Z` |
| 锁文件 | `/run/lock/asset-workbench-deploy.lock`，inode 保留、未 unlink |
| 实际镜像 | `sha256:2df8353e11ee2025a2c9e716d32965d07acd1ec866b0cc6c28bc84b6326e9221` |
| 镜像 revision | `2d28125a4c7c8248452fae3cbd0d36d50775642c`（PR40） |
| api/worker 状态 | running；`RestartCount=0`；健康检查通过 |

### 11.2 env / DB / 容器结果

- `.env`：落地前 sha256 `45adca9b29033131310ed278e69dd4e01028cc4bccbc30bf1b121149a386d2e7`，落地后 `7e6582a1e785390ae222b1bdc2c546a231812238417b9d920fd7205a04612343`；只新增 `HUNTER_SOURCE_DAILY_MAX_POINTS=100`。
- `docker-compose.yml`：落地前 sha256 `119aa3709c013bf98607c618871ac68b5c03983fb9fda5186310864a58493df0`，落地后 `b053e5d7e389032d67b3f029fcaf5094f71184a6eff4fe7ae315e159e8d70377`；api/worker 各新增 `HUNTER_SOURCE_DAILY_MAX_POINTS: ${HUNTER_SOURCE_DAILY_MAX_POINTS:-100}`，ymicp 未加。
- 运行时 settings：`hunter_source_daily_max_points=100`，`hunter_daily_max_points=500`。
- DB：`enabled_queries=8`；`hunter.enabled=true`、`refresh_seconds=86400`、`next_due_at=2026-12-08T03:58:00Z`；`fetch_interval_seconds=86400`、`probe_interval_seconds=600`；其余 96 条语句 disabled。
- **需要如实记录的偏差**：重建命令 `up -d --no-build api worker` 没有加 `--no-deps`，compose 同时 recreate 了 `postgres-1`（不是只重建 api/worker）。postgres 在 `2026-12-08T03:57:48Z` 被重建，`RestartCount=0`；使用原 `postgres:16-alpine` 镜像和原 `postgres_data` volume，启动后 healthy。核验 `schema_migrations=55`、`proxy_pool_nodes=43`、`hunter_proxy_queries=104`、`hunter_daily_budgets=3`，预检时无 running/queued 任务，未观察到数据丢失。`ymicp` 与 `proxy-inventory-admin` 未重启。这是操作偏差，不淡化；下次同类窗口必须使用 `up -d --no-deps --no-build api worker`。

### 11.3 首轮真实刷新

| 项 | 值 |
|---|---|
| run id | `594f8f5f-e6b8-40ff-892b-990d8e7d30e4` |
| 状态 | `succeeded` / `done` |
| 开始–结束 | `2026-12-08T03:58:59Z` – `2026-12-08T04:00:18Z` |
| raw / fetched | 80 / 80 |
| unique | 72 |
| added | **0** |
| duplicate / cooldown_skipped / rejected | 11 / 45 / 16 |
| stage1_ok / stage1_done | 3 / 18 |
| stage2_done / tls_ok / global_ok / cn_ok | 3 / 2 / 2 / 2 |
| 生产账本扣点 | `reserved=100`，`confirmed_spent=2`，`spent=2`，结算退回 98 |
| 新增 tyc_ok | **0**；池内 `hunter` 来源 tyc_ok 总数保持 10 |
| 未知收费请求 | 0 |

8 条语句首轮 `last_total` / `last_hit_count`：

| 语句 | page_size | pages | last_total | last_hit_count |
|---|---:|---:|---:|---:|
| SOCKS5 精准 长尾 中国电信 | 10 | 2 | 184 | 20 |
| SOCKS5 电信 端口<5000 | 10 | 2 | 11 | 11 |
| SOCKS5 电信 湖北 | 10 | 1 | 27 | 10 |
| SOCKS5 电信 湖南 | 10 | 1 | 28 | 10 |
| SOCKS5 电信 陕西 | 10 | 1 | 7 | 7 |
| SOCKS5 电信 江苏 | 10 | 1 | 55 | 10 |
| SOCKS5 云ISP排除 高位端口 | 10 | 1 | 211 | 10 |
| HTTP CONNECT 精准 常用口 1/3 | 10 | 1 | 2 | 2 |

说明：首轮 8 条语句都实际执行并写回 `last_total`；Hunter 对已见过/冷却的候选只确认了 2 分消耗，预留 100 分按结算退回 98，不是“语句没跑”。新增 0 个节点、0 个新 tyc，说明测试阶段已把首屏可用出口基本抽干；下一轮在 2026-12-09 04:00Z 左右再跑，日常仍按 80 分/天、上限 100 估。

### 11.4 验收

- `/api/health` → `{"status":"ok"}`。
- `proxy_sources.hunter.enabled=true`、`refresh_seconds=86400`、`next_due_at=2026-12-09T04:00:18Z`、`last_error=''`。
- `proxy_pool_settings.probe_interval_seconds=600`、`fetch_interval_seconds=86400`。
- `hunter_proxy_queries` 8 enabled；其余 disabled。
- api/worker `RestartCount=0`；worker 日志有 `hunter proxy probe: ok=6 failed=0 skipped=0`；无 `Traceback` / `automatic_budget_disabled` / `未配置开关` / `ERROR`。
- 生产账本 `remaining=498, spent=2, confirmed_spent=2`；测试账本 `remaining=1362, spent=638, confirmed=618`。
- 余额 `500 免费 + 2304 权益 = 2804`；免费 500 全程未动，本次累计 620 分全部来自权益。

### 11.5 文档与后续

- 本报告与 `HUNTER_PROXY_QUERY_EVAL_20261208.sql` / `.rollback.sql` 只在仓库文档目录；旧机已失联，旧机的 `/root/...` 证据副本不再作为可访问路径。新机 59.110.41.5 的配置由协调者注入，本 PR 只提交文档，不部署、不改运行代码。
- 当前生效 100；目标 500 受镜像 `settings.py le=100` 限制。等独立 worker 的 `le=500` 小改动合并并发布新镜像后，下一次窗口只把 env 改成 500（预计日耗 80，不需要立即提高）。新机部署时由协调者注入；本文不依赖旧机。
- 下次 api/worker-only 重建务必加 `--no-deps`，避免再次 recreate postgres。

## 附录 A：逐语句实测明细

> 扣点列是余额前后差；`stage1` 为通过/检测数；`新增` 为 `proxy_pool_nodes` 的首次插入；`tyc_ok` 为当次直接命中（不含延迟复检）。S3 吉林/黑龙江首跑在 PR40 重启时被中断，表中按首跑扣点记，重跑行单列 0 分。

| # | 阶段 | 语句 | total | 返回 | 新增 | stage1通过/检测 | global_ok | tyc_ok | 扣点 | 耗时(s) | 备注 |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 1 | S0 基线 | SOCKS5 精准 长尾 中国电信 | 184 | 20 | 3 | 6/20 | 3 | 2 | 20 | 25.2 |  |
| 2 | S1 现有语句+格式探针 | SOCKS5 精准 长尾 中国电信 | 184 | 10 | 0 | 0/0 | 0 | 0 | 0 | 16.5 |  |
| 3 | S1 现有语句+格式探针 | SOCKS5 精准 长尾 中国联通 | 29 | 10 | 0 | 0/10 | 0 | 0 | 10 | 24.4 |  |
| 4 | S1 现有语句+格式探针 | SOCKS5 精准 长尾 中国移动 | 77 | 10 | 1 | 6/10 | 1 | 0 | 10 | 23.7 |  |
| 5 | S1 现有语句+格式探针 | HTTP CONNECT 精准 长尾 中国电信 |  |  |  | - | - | - | - | 16.1 | HunterError: Hunter 拒绝访问（HTTP 403）：请检查出口 IP 是否在国内 |
| 6 | S1 现有语句+格式探针 | HTTP CONNECT 精准 长尾 中国联通 | 3 | 3 | 0 | 1/2 | 0 | 0 | 3 | 24.6 |  |
| 7 | S1 现有语句+格式探针 | HTTP CONNECT 精准 长尾 中国移动 | 0 | 0 | 0 | 0/0 | 0 | 0 | 1 | 23.3 |  |
| 8 | S1 现有语句+格式探针 | SOCKS5 中国高频端口 | 228 | 10 | 0 | 3/4 | 0 | 0 | 10 | 24.0 |  |
| 9 | S1 现有语句+格式探针 | HTTP CONNECT 精准 常用口 1/3 | 2 | 2 | 0 | 1/2 | 0 | 0 | 2 | 24.1 |  |
| 10 | S1 现有语句+格式探针 | EVAL V1 省级-江西 | 18 | 10 | 0 | 0/7 | 0 | 0 | 10 | 23.9 |  |
| 11 | S1 现有语句+格式探针 | EVAL V2 省级-江西省 | 18 | 10 | 0 | 0/0 | 0 | 0 | 0 | 24.0 |  |
| 12 | S1 现有语句+格式探针 | EVAL V3 市级-南昌 | 9 | 9 | 0 | 0/4 | 0 | 0 | 9 | 23.8 |  |
| 13 | S1 现有语句+格式探针 | EVAL V4 市级-南昌市 | 9 | 9 | 0 | 0/0 | 0 | 0 | 0 | 24.3 |  |
| 14 | S1 现有语句+格式探针 | EVAL V5 ASN-4134 |  |  |  | - | - | - | - | 23.8 | HunterProxyPoolError: Hunter 查询失败（400）：连接符 && 后必须为支持查询的关键词或左括号,错误的关键词：ip.asn |
| 15 | S1 现有语句+格式探针 | EVAL V6 ASN-排除云厂商 |  |  |  | - | - | - | - | 24.1 | HunterProxyPoolError: Hunter 查询失败（400）：连接符 && 后必须为支持查询的关键词或左括号,错误的关键词：ip.asn |
| 16 | S1 现有语句+格式探针 | EVAL V7 SOCKS4-CN |  |  |  | - | - | - | - | 24.1 | HunterProxyPoolTooBroad: 语法过宽，疑似未过滤代理特征：total=113685 超过上限 5000，已拒绝拉取 |
| 17 | S1 现有语句+格式探针 | EVAL V8 SOCKS4-banner-0x5a | 0 | 0 | 0 | 0/0 | 0 | 0 | 1 | 23.8 |  |
| 18 | S2a 省份/端口/云ISP/SOCKS4 | EVAL P-电信-广东 | 52 | 10 | 0 | 1/5 | 0 | 0 | 10 | 16.5 |  |
| 19 | S2a 省份/端口/云ISP/SOCKS4 | EVAL P-电信-江苏 | 55 | 10 | 1 | 1/9 | 1 | 0 | 10 | 29.2 |  |
| 20 | S2a 省份/端口/云ISP/SOCKS4 | EVAL P-电信-浙江 | 51 | 10 | 0 | 1/9 | 0 | 0 | 10 | 20.6 |  |
| 21 | S2a 省份/端口/云ISP/SOCKS4 | EVAL P-电信-安徽 | 28 | 10 | 0 | 0/6 | 0 | 0 | 10 | 39.9 |  |
| 22 | S2a 省份/端口/云ISP/SOCKS4 | EVAL P-电信-湖北 | 27 | 10 | 1 | 1/10 | 1 | 1 | 10 | 24.2 |  |
| 23 | S2a 省份/端口/云ISP/SOCKS4 | EVAL P-电信-湖南 | 28 | 10 | 2 | 2/10 | 2 | 1 | 10 | 24.0 |  |
| 24 | S2a 省份/端口/云ISP/SOCKS4 | EVAL P-电信-四川 | 55 | 10 | 0 | 1/10 | 0 | 0 | 10 | 24.0 |  |
| 25 | S2a 省份/端口/云ISP/SOCKS4 | EVAL P-电信-山东 | 20 | 10 | 1 | 2/10 | 1 | 0 | 10 | 24.0 |  |
| 26 | S2a 省份/端口/云ISP/SOCKS4 | EVAL P-电信-河南 | 6 | 6 | 1 | 1/6 | 1 | 0 | 6 | 26.6 |  |
| 27 | S2a 省份/端口/云ISP/SOCKS4 | EVAL P-电信-河北 | 2 | 2 | 0 | 0/2 | 0 | 0 | 2 | 23.9 |  |
| 28 | S2a 省份/端口/云ISP/SOCKS4 | EVAL P-电信-福建 | 45 | 10 | 1 | 2/10 | 1 | 0 | 10 | 24.1 |  |
| 29 | S2a 省份/端口/云ISP/SOCKS4 | EVAL P-电信-上海 | 39 | 10 | 1 | 3/10 | 1 | 0 | 10 | 26.3 |  |
| 30 | S2a 省份/端口/云ISP/SOCKS4 | EVAL P-电信-北京 | 17 | 10 | 1 | 3/10 | 1 | 0 | 10 | 23.9 |  |
| 31 | S2a 省份/端口/云ISP/SOCKS4 | EVAL P-电信-重庆 | 15 | 10 | 0 | 0/9 | 0 | 0 | 10 | 30.0 |  |
| 32 | S2a 省份/端口/云ISP/SOCKS4 | EVAL P-电信-陕西 | 7 | 7 | 1 | 3/7 | 1 | 1 | 7 | 17.8 |  |
| 33 | S2a 省份/端口/云ISP/SOCKS4 | EVAL P-电信-广西 | 0 | 0 | 0 | 0/0 | 0 | 0 | 1 | 24.0 |  |
| 34 | S2a 省份/端口/云ISP/SOCKS4 | EVAL R-电信-端口<5000 | 11 | 10 | 2 | 2/7 | 2 | 2 | 10 | 33.9 |  |
| 35 | S2a 省份/端口/云ISP/SOCKS4 | EVAL R-电信-端口5000-9999 | 39 | 10 | 0 | 3/5 | 0 | 0 | 10 | 16.6 |  |
| 36 | S2a 省份/端口/云ISP/SOCKS4 | EVAL R-电信-端口10000-19999 | 16 | 10 | 0 | 0/6 | 0 | 0 | 10 | 25.2 |  |
| 37 | S2a 省份/端口/云ISP/SOCKS4 | EVAL R-电信-端口>=20000 | 31 | 10 | 0 | 0/3 | 0 | 0 | 10 | 22.8 |  |
| 38 | S2a 省份/端口/云ISP/SOCKS4 | EVAL A-云ISP排除-SOCKS5 | 211 | 10 | 1 | 6/6 | 1 | 1 | 10 | 26.3 |  |
| 39 | S2a 省份/端口/云ISP/SOCKS4 | EVAL A-云ISP排除-HTTP | 5 | 5 | 0 | 1/4 | 0 | 0 | 5 | 24.2 |  |
| 40 | S2a 省份/端口/云ISP/SOCKS4 | EVAL S-SOCKS4-高位窄口 |  |  |  | - | - | - | - | 24.2 | HunterProxyPoolTooBroad: 语法过宽，疑似未过滤代理特征：total=37451 超过上限 5000，已拒绝拉取 |
| 41 | S2b 联通/移动/HTTP/城市 | EVAL P-联通-广东 | 8 | 8 | 0 | 0/8 | 0 | 0 | 8 | 16.7 |  |
| 42 | S2b 联通/移动/HTTP/城市 | EVAL P-联通-江苏 | 5 | 5 | 0 | 0/5 | 0 | 0 | 5 | 23.7 |  |
| 43 | S2b 联通/移动/HTTP/城市 | EVAL P-联通-浙江 | 8 | 8 | 0 | 0/8 | 0 | 0 | 8 | 24.0 |  |
| 44 | S2b 联通/移动/HTTP/城市 | EVAL P-联通-山东 | 16 | 10 | 0 | 0/10 | 0 | 0 | 10 | 24.0 |  |
| 45 | S2b 联通/移动/HTTP/城市 | EVAL P-联通-河南 | 11 | 10 | 0 | 0/10 | 0 | 0 | 10 | 24.0 |  |
| 46 | S2b 联通/移动/HTTP/城市 | EVAL P-联通-河北 | 6 | 6 | 0 | 0/6 | 0 | 0 | 6 | 25.8 |  |
| 47 | S2b 联通/移动/HTTP/城市 | EVAL P-联通-辽宁 | 18 | 10 | 0 | 0/10 | 0 | 0 | 10 | 22.3 |  |
| 48 | S2b 联通/移动/HTTP/城市 | EVAL P-联通-四川 | 15 | 10 | 0 | 0/10 | 0 | 0 | 10 | 39.9 |  |
| 49 | S2b 联通/移动/HTTP/城市 | EVAL P-联通-湖北 | 3 | 3 | 0 | 0/3 | 0 | 0 | 3 | 24.3 |  |
| 50 | S2b 联通/移动/HTTP/城市 | EVAL P-联通-湖南 | 0 | 0 | 0 | 0/0 | 0 | 0 | 1 | 23.8 |  |
| 51 | S2b 联通/移动/HTTP/城市 | EVAL P-移动-广东 | 9 | 9 | 0 | 0/9 | 0 | 0 | 9 | 23.9 |  |
| 52 | S2b 联通/移动/HTTP/城市 | EVAL P-移动-江苏 | 11 | 10 | 0 | 0/10 | 0 | 0 | 10 | 24.0 |  |
| 53 | S2b 联通/移动/HTTP/城市 | EVAL P-移动-浙江 | 3 | 3 | 0 | 0/3 | 0 | 0 | 3 | 24.0 |  |
| 54 | S2b 联通/移动/HTTP/城市 | EVAL P-移动-山东 | 8 | 8 | 0 | 2/8 | 0 | 0 | 8 | 23.8 |  |
| 55 | S2b 联通/移动/HTTP/城市 | EVAL P-移动-河南 | 1 | 1 | 0 | 0/1 | 0 | 0 | 1 | 24.3 |  |
| 56 | S2b 联通/移动/HTTP/城市 | EVAL P-移动-四川 | 3 | 3 | 0 | 0/3 | 0 | 0 | 3 | 24.4 |  |
| 57 | S2b 联通/移动/HTTP/城市 | EVAL P-HTTP电信-广东 | 0 | 0 | 0 | 0/0 | 0 | 0 | 1 | 23.4 |  |
| 58 | S2b 联通/移动/HTTP/城市 | EVAL P-HTTP电信-江苏 | 67 | 10 | 0 | 0/10 | 0 | 0 | 10 | 24.2 |  |
| 59 | S2b 联通/移动/HTTP/城市 | EVAL P-HTTP电信-浙江 | 2 | 2 | 0 | 0/0 | 0 | 0 | 2 | 23.9 |  |
| 60 | S2b 联通/移动/HTTP/城市 | EVAL P-HTTP电信-安徽 | 1 | 1 | 0 | 0/1 | 0 | 0 | 1 | 23.8 |  |
| 61 | S2b 联通/移动/HTTP/城市 | EVAL P-HTTP电信-湖北 | 1 | 1 | 0 | 1/1 | 0 | 0 | 1 | 34.1 |  |
| 62 | S2b 联通/移动/HTTP/城市 | EVAL P-HTTP电信-湖南 | 0 | 0 | 0 | 0/0 | 0 | 0 | 1 | 16.8 |  |
| 63 | S2b 联通/移动/HTTP/城市 | EVAL R-电信低端口-广东 | 23 | 10 | 0 | 1/9 | 0 | 0 | 10 | 23.7 |  |
| 64 | S2b 联通/移动/HTTP/城市 | EVAL R-电信低端口-江苏 | 11 | 10 | 0 | 0/8 | 0 | 0 | 10 | 24.0 |  |
| 65 | S2b 联通/移动/HTTP/城市 | EVAL R-电信低端口-浙江 | 8 | 8 | 0 | 0/8 | 0 | 0 | 8 | 24.1 |  |
| 66 | S2b 联通/移动/HTTP/城市 | EVAL R-电信低端口-安徽 | 1 | 1 | 0 | 0/1 | 0 | 0 | 1 | 23.9 |  |
| 67 | S2b 联通/移动/HTTP/城市 | EVAL R-电信低端口-湖北 | 8 | 8 | 0 | 0/8 | 0 | 0 | 8 | 24.1 |  |
| 68 | S2b 联通/移动/HTTP/城市 | EVAL R-电信低端口-湖南 | 3 | 3 | 0 | 0/3 | 0 | 0 | 3 | 24.1 |  |
| 69 | S2b 联通/移动/HTTP/城市 | EVAL R-联通低端口 | 41 | 10 | 0 | 0/5 | 0 | 0 | 10 | 39.8 |  |
| 70 | S2b 联通/移动/HTTP/城市 | EVAL R-移动低端口 | 23 | 10 | 0 | 1/5 | 0 | 0 | 10 | 24.0 |  |
| 71 | S2b 联通/移动/HTTP/城市 | EVAL R-HTTP低端口 | 3 | 3 | 0 | 0/0 | 0 | 0 | 3 | 24.2 |  |
| 72 | S2b 联通/移动/HTTP/城市 | EVAL C-电信-深圳 | 21 | 10 | 0 | 1/4 | 0 | 0 | 10 | 23.8 |  |
| 73 | S2b 联通/移动/HTTP/城市 | EVAL C-电信-广州 | 14 | 10 | 1 | 2/7 | 1 | 0 | 10 | 24.2 |  |
| 74 | S2b 联通/移动/HTTP/城市 | EVAL C-电信-杭州 | 24 | 10 | 0 | 1/9 | 0 | 0 | 10 | 23.9 |  |
| 75 | S2b 联通/移动/HTTP/城市 | EVAL C-电信-南京 | 3 | 3 | 0 | 0/3 | 0 | 0 | 3 | 24.4 |  |
| 76 | S2c1 定向低端口/宁波/西安/云南/贵州 | EVAL R-电信-端口<1024 | 4 | 4 | 0 | 0/2 | 0 | 0 | 4 | 16.8 |  |
| 77 | S2c1 定向低端口/宁波/西安/云南/贵州 | EVAL R-电信-端口189 | 2 | 2 | 0 | 0/0 | 0 | 0 | 2 | 23.7 |  |
| 78 | S2c1 定向低端口/宁波/西安/云南/贵州 | EVAL R-电信-port_count<3 | 124 | 10 | 0 | 0/0 | 0 | 0 | 10 | 24.0 |  |
| 79 | S2c1 定向低端口/宁波/西安/云南/贵州 | EVAL C-电信-宁波 | 19 | 10 | 0 | 0/4 | 0 | 0 | 10 | 24.0 |  |
| 80 | S2c1 定向低端口/宁波/西安/云南/贵州 | EVAL R-电信-宁波低端口 | 6 | 6 | 0 | 0/0 | 0 | 0 | 6 | 24.1 |  |
| 81 | S2c1 定向低端口/宁波/西安/云南/贵州 | EVAL C-电信-西安 | 6 | 6 | 0 | 1/3 | 0 | 0 | 6 | 26.9 |  |
| 82 | S2c1 定向低端口/宁波/西安/云南/贵州 | EVAL P-电信-云南 | 5 | 5 | 0 | 0/4 | 0 | 0 | 5 | 21.0 |  |
| 83 | S2c1 定向低端口/宁波/西安/云南/贵州 | EVAL P-电信-贵州 | 14 | 10 | 0 | 0/10 | 0 | 0 | 10 | 39.9 |  |
| 84 | S2c2 全ISP低端口/武汉/长沙 | EVAL R-全ISP-低端口<5000 | 1421 | 10 | 0 | 1/9 | 0 | 0 | 10 | 16.6 |  |
| 85 | S2c2 全ISP低端口/武汉/长沙 | EVAL R-全ISP-特权端口<1024 | 4 | 4 | 0 | 0/1 | 0 | 0 | 4 | 23.9 |  |
| 86 | S2c2 全ISP低端口/武汉/长沙 | EVAL R-全ISP-1024-4999 | 1417 | 10 | 0 | 0/0 | 0 | 0 | 10 | 23.9 |  |
| 87 | S2c2 全ISP低端口/武汉/长沙 | EVAL C-电信-武汉 | 11 | 10 | 0 | 1/9 | 0 | 0 | 10 | 24.0 |  |
| 88 | S2c2 全ISP低端口/武汉/长沙 | EVAL C-电信-长沙 | 16 | 10 | 0 | 0/7 | 0 | 0 | 10 | 23.9 |  |
| 89 | S3 未覆盖电信省份 | EVAL P-电信-山西 | 1 | 1 | 0 | 0/0 | 0 | 0 | 1 |  |  |
| 90 | S3 未覆盖电信省份 | EVAL P-电信-甘肃 | 2 | 2 | 0 | 0/0 | 0 | 0 | 2 |  |  |
| 91 | S3 未覆盖电信省份 | EVAL P-电信-新疆 | 0 | 0 | 0 | 0/0 | 0 | 0 | 1 |  |  |
| 92 | S3 未覆盖电信省份 | EVAL P-电信-海南 | 0 | 0 | 0 | 0/0 | 0 | 0 | 1 |  |  |
| 93 | S3 未覆盖电信省份 | EVAL P-电信-天津 | 5 | 5 | 0 | 0/0 | 0 | 0 | 5 |  |  |
| 94 | S3 未覆盖电信省份 | EVAL P-电信-内蒙古 | 3 | 3 | 0 | 0/0 | 0 | 0 | 3 |  |  |
| 95 | S3 未覆盖电信省份 | EVAL P-电信-吉林 | 3 | 3 | 0 | 0/0 | 0 | 0 | 3 |  |  |
| 96 | S3 未覆盖电信省份 | EVAL P-电信-黑龙江 | 1 | 1 | 0 | 0/0 | 0 | 0 | 1 |  |  |
| 97 | S3 重跑（容器重启后） | EVAL P-电信-吉林 | 3 | 3 | 0 | 0/0 | 0 | 0 | 0 | 16.6 |  |
| 98 | S3 重跑（容器重启后） | EVAL P-电信-黑龙江 | 1 | 1 | 0 | 0/0 | 0 | 0 | 0 | 23.9 |  |

## 附录 B：语句语法

| 语句 | Hunter 语法 |
|---|---|
| SOCKS5 精准 长尾 中国电信 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&(ip.port!="1080"&&ip.port!="10808"&&ip.port!="10809"&&ip.port!="7890"&&ip.port!="7891"&&ip.port!="4145")&&ip.isp="中国电信"` |
| SOCKS5 精准 长尾 中国联通 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&(ip.port!="1080"&&ip.port!="10808"&&ip.port!="10809"&&ip.port!="7890"&&ip.port!="7891"&&ip.port!="4145")&&ip.isp="中国联通"` |
| SOCKS5 精准 长尾 中国移动 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&(ip.port!="1080"&&ip.port!="10808"&&ip.port!="10809"&&ip.port!="7890"&&ip.port!="7891"&&ip.port!="4145")&&ip.isp="中国移动"` |
| HTTP CONNECT 精准 长尾 中国电信 | `protocol=="http"&&(protocol.banner="HTTP/1.1 200 Connection established"\|\|protocol.banner="HTTP/1.0 200 Connection established"\|\|protocol.banner="HTTP/1.1 200 Connection Established"\|\|protocol.banner="HTTP/1.0 200 Connection Established")&&ip.country="CN"&&(ip.port!="3128"&&ip.port!="8080"&&ip.port!="8081"&&ip.port!="8000"&&ip.port!="8888"&&ip.port!="80"&&ip.port!="443")&&ip.isp="中国电信"` |
| HTTP CONNECT 精准 长尾 中国联通 | `protocol=="http"&&(protocol.banner="HTTP/1.1 200 Connection established"\|\|protocol.banner="HTTP/1.0 200 Connection established"\|\|protocol.banner="HTTP/1.1 200 Connection Established"\|\|protocol.banner="HTTP/1.0 200 Connection Established")&&ip.country="CN"&&(ip.port!="3128"&&ip.port!="8080"&&ip.port!="8081"&&ip.port!="8000"&&ip.port!="8888"&&ip.port!="80"&&ip.port!="443")&&ip.isp="中国联通"` |
| HTTP CONNECT 精准 长尾 中国移动 | `protocol=="http"&&(protocol.banner="HTTP/1.1 200 Connection established"\|\|protocol.banner="HTTP/1.0 200 Connection established"\|\|protocol.banner="HTTP/1.1 200 Connection Established"\|\|protocol.banner="HTTP/1.0 200 Connection Established")&&ip.country="CN"&&(ip.port!="3128"&&ip.port!="8080"&&ip.port!="8081"&&ip.port!="8000"&&ip.port!="8888"&&ip.port!="80"&&ip.port!="443")&&ip.isp="中国移动"` |
| SOCKS5 中国高频端口 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.port_count<"2"&&ip.port>="5000"` |
| HTTP CONNECT 精准 常用口 1/3 | `protocol=="http"&&(protocol.banner="HTTP/1.1 200 Connection established"\|\|protocol.banner="HTTP/1.0 200 Connection established"\|\|protocol.banner="HTTP/1.1 200 Connection Established"\|\|protocol.banner="HTTP/1.0 200 Connection Established")&&ip.country="CN"&&(ip.port=="3128"\|\|ip.port=="8080"\|\|ip.port=="8081")` |
| EVAL V1 省级-江西 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="江西"` |
| EVAL V2 省级-江西省 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="江西省"` |
| EVAL V3 市级-南昌 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.city="南昌"` |
| EVAL V4 市级-南昌市 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.city="南昌市"` |
| EVAL V5 ASN-4134 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.asn="4134"` |
| EVAL V6 ASN-排除云厂商 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.asn!="14061"&&ip.asn!="16509"&&ip.asn!="45102"&&ip.asn!="132203"&&ip.asn!="20473"` |
| EVAL V7 SOCKS4-CN | `protocol=="socks4"&&ip.country="CN"` |
| EVAL V8 SOCKS4-banner-0x5a | `protocol=="socks4"&&protocol.banner="0x5a"&&ip.country="CN"` |
| EVAL P-电信-广东 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="广东"` |
| EVAL P-电信-江苏 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="江苏"` |
| EVAL P-电信-浙江 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="浙江"` |
| EVAL P-电信-安徽 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="安徽"` |
| EVAL P-电信-湖北 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="湖北"` |
| EVAL P-电信-湖南 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="湖南"` |
| EVAL P-电信-四川 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="四川"` |
| EVAL P-电信-山东 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="山东"` |
| EVAL P-电信-河南 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="河南"` |
| EVAL P-电信-河北 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="河北"` |
| EVAL P-电信-福建 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="福建"` |
| EVAL P-电信-上海 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="上海"` |
| EVAL P-电信-北京 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="北京"` |
| EVAL P-电信-重庆 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="重庆"` |
| EVAL P-电信-陕西 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="陕西"` |
| EVAL P-电信-广西 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="广西"` |
| EVAL R-电信-端口<5000 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&(ip.port!="1080"&&ip.port!="10808"&&ip.port!="10809"&&ip.port!="7890"&&ip.port!="7891"&&ip.port!="4145")&&ip.isp="中国电信"&&ip.port_count<"2"&&ip.port<"5000"` |
| EVAL R-电信-端口5000-9999 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&(ip.port!="1080"&&ip.port!="10808"&&ip.port!="10809"&&ip.port!="7890"&&ip.port!="7891"&&ip.port!="4145")&&ip.isp="中国电信"&&ip.port_count<"2"&&ip.port>="5000"&&ip.port<"10000"` |
| EVAL R-电信-端口10000-19999 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&(ip.port!="1080"&&ip.port!="10808"&&ip.port!="10809"&&ip.port!="7890"&&ip.port!="7891"&&ip.port!="4145")&&ip.isp="中国电信"&&ip.port_count<"2"&&ip.port>="10000"&&ip.port<"20000"` |
| EVAL R-电信-端口>=20000 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&(ip.port!="1080"&&ip.port!="10808"&&ip.port!="10809"&&ip.port!="7890"&&ip.port!="7891"&&ip.port!="4145")&&ip.isp="中国电信"&&ip.port_count<"2"&&ip.port>="20000"` |
| EVAL A-云ISP排除-SOCKS5 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp!="阿里云"&&ip.isp!="腾讯云"&&ip.isp!="华为云"&&ip.isp!="移动云"&&ip.port_count<"2"&&ip.port>="5000"` |
| EVAL A-云ISP排除-HTTP | `protocol=="http"&&(protocol.banner="HTTP/1.1 200 Connection established"\|\|protocol.banner="HTTP/1.0 200 Connection established"\|\|protocol.banner="HTTP/1.1 200 Connection Established"\|\|protocol.banner="HTTP/1.0 200 Connection Established")&&ip.country="CN"&&ip.isp!="阿里云"&&ip.isp!="腾讯云"&&ip.isp!="华为云"&&ip.isp!="移动云"&&ip.port_count<"2"` |
| EVAL S-SOCKS4-高位窄口 | `protocol=="socks4"&&ip.country="CN"&&ip.port_count<"2"&&ip.port>="10000"` |
| EVAL P-联通-广东 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国联通"&&ip.province="广东"` |
| EVAL P-联通-江苏 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国联通"&&ip.province="江苏"` |
| EVAL P-联通-浙江 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国联通"&&ip.province="浙江"` |
| EVAL P-联通-山东 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国联通"&&ip.province="山东"` |
| EVAL P-联通-河南 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国联通"&&ip.province="河南"` |
| EVAL P-联通-河北 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国联通"&&ip.province="河北"` |
| EVAL P-联通-辽宁 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国联通"&&ip.province="辽宁"` |
| EVAL P-联通-四川 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国联通"&&ip.province="四川"` |
| EVAL P-联通-湖北 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国联通"&&ip.province="湖北"` |
| EVAL P-联通-湖南 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国联通"&&ip.province="湖南"` |
| EVAL P-移动-广东 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国移动"&&ip.province="广东"` |
| EVAL P-移动-江苏 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国移动"&&ip.province="江苏"` |
| EVAL P-移动-浙江 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国移动"&&ip.province="浙江"` |
| EVAL P-移动-山东 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国移动"&&ip.province="山东"` |
| EVAL P-移动-河南 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国移动"&&ip.province="河南"` |
| EVAL P-移动-四川 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国移动"&&ip.province="四川"` |
| EVAL P-HTTP电信-广东 | `protocol=="http"&&(protocol.banner="HTTP/1.1 200 Connection established"\|\|protocol.banner="HTTP/1.0 200 Connection established"\|\|protocol.banner="HTTP/1.1 200 Connection Established"\|\|protocol.banner="HTTP/1.0 200 Connection Established")&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="广东"` |
| EVAL P-HTTP电信-江苏 | `protocol=="http"&&(protocol.banner="HTTP/1.1 200 Connection established"\|\|protocol.banner="HTTP/1.0 200 Connection established"\|\|protocol.banner="HTTP/1.1 200 Connection Established"\|\|protocol.banner="HTTP/1.0 200 Connection Established")&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="江苏"` |
| EVAL P-HTTP电信-浙江 | `protocol=="http"&&(protocol.banner="HTTP/1.1 200 Connection established"\|\|protocol.banner="HTTP/1.0 200 Connection established"\|\|protocol.banner="HTTP/1.1 200 Connection Established"\|\|protocol.banner="HTTP/1.0 200 Connection Established")&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="浙江"` |
| EVAL P-HTTP电信-安徽 | `protocol=="http"&&(protocol.banner="HTTP/1.1 200 Connection established"\|\|protocol.banner="HTTP/1.0 200 Connection established"\|\|protocol.banner="HTTP/1.1 200 Connection Established"\|\|protocol.banner="HTTP/1.0 200 Connection Established")&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="安徽"` |
| EVAL P-HTTP电信-湖北 | `protocol=="http"&&(protocol.banner="HTTP/1.1 200 Connection established"\|\|protocol.banner="HTTP/1.0 200 Connection established"\|\|protocol.banner="HTTP/1.1 200 Connection Established"\|\|protocol.banner="HTTP/1.0 200 Connection Established")&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="湖北"` |
| EVAL P-HTTP电信-湖南 | `protocol=="http"&&(protocol.banner="HTTP/1.1 200 Connection established"\|\|protocol.banner="HTTP/1.0 200 Connection established"\|\|protocol.banner="HTTP/1.1 200 Connection Established"\|\|protocol.banner="HTTP/1.0 200 Connection Established")&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="湖南"` |
| EVAL R-电信低端口-广东 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="广东"&&ip.port_count<"2"&&ip.port>="1024"&&ip.port<"5000"` |
| EVAL R-电信低端口-江苏 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="江苏"&&ip.port_count<"2"&&ip.port>="1024"&&ip.port<"5000"` |
| EVAL R-电信低端口-浙江 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="浙江"&&ip.port_count<"2"&&ip.port>="1024"&&ip.port<"5000"` |
| EVAL R-电信低端口-安徽 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="安徽"&&ip.port_count<"2"&&ip.port>="1024"&&ip.port<"5000"` |
| EVAL R-电信低端口-湖北 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="湖北"&&ip.port_count<"2"&&ip.port>="1024"&&ip.port<"5000"` |
| EVAL R-电信低端口-湖南 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="湖南"&&ip.port_count<"2"&&ip.port>="1024"&&ip.port<"5000"` |
| EVAL R-联通低端口 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国联通"&&ip.port_count<"2"&&ip.port>="1024"&&ip.port<"5000"` |
| EVAL R-移动低端口 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国移动"&&ip.port_count<"2"&&ip.port>="1024"&&ip.port<"5000"` |
| EVAL R-HTTP低端口 | `protocol=="http"&&(protocol.banner="HTTP/1.1 200 Connection established"\|\|protocol.banner="HTTP/1.0 200 Connection established"\|\|protocol.banner="HTTP/1.1 200 Connection Established"\|\|protocol.banner="HTTP/1.0 200 Connection Established")&&ip.country="CN"&&ip.port_count<"2"&&ip.port>="1024"&&ip.port<"5000"` |
| EVAL C-电信-深圳 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.city="深圳"` |
| EVAL C-电信-广州 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.city="广州"` |
| EVAL C-电信-杭州 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.city="杭州"` |
| EVAL C-电信-南京 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.city="南京"` |
| EVAL R-电信-端口<1024 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&(ip.port!="1080"&&ip.port!="10808"&&ip.port!="10809"&&ip.port!="7890"&&ip.port!="7891"&&ip.port!="4145")&&ip.isp="中国电信"&&ip.port<"1024"` |
| EVAL R-电信-端口189 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&(ip.port!="1080"&&ip.port!="10808"&&ip.port!="10809"&&ip.port!="7890"&&ip.port!="7891"&&ip.port!="4145")&&ip.isp="中国电信"&&ip.port=="189"` |
| EVAL R-电信-port_count<3 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&(ip.port!="1080"&&ip.port!="10808"&&ip.port!="10809"&&ip.port!="7890"&&ip.port!="7891"&&ip.port!="4145")&&ip.isp="中国电信"&&ip.port_count<"3"` |
| EVAL C-电信-宁波 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.city="宁波"` |
| EVAL R-电信-宁波低端口 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.city="宁波"&&ip.port<"5000"` |
| EVAL C-电信-西安 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.city="西安"` |
| EVAL P-电信-云南 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="云南"` |
| EVAL P-电信-贵州 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="贵州"` |
| EVAL R-全ISP-低端口<5000 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.port_count<"2"&&ip.port<"5000"` |
| EVAL R-全ISP-特权端口<1024 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.port_count<"2"&&ip.port<"1024"` |
| EVAL R-全ISP-1024-4999 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.port_count<"2"&&ip.port>="1024"&&ip.port<"5000"` |
| EVAL C-电信-武汉 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.city="武汉"` |
| EVAL C-电信-长沙 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.city="长沙"` |
| EVAL P-电信-山西 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="山西"` |
| EVAL P-电信-甘肃 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="甘肃"` |
| EVAL P-电信-新疆 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="新疆"` |
| EVAL P-电信-海南 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="海南"` |
| EVAL P-电信-天津 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="天津"` |
| EVAL P-电信-内蒙古 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="内蒙古"` |
| EVAL P-电信-吉林 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="吉林"` |
| EVAL P-电信-黑龙江 | `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"&&ip.province="黑龙江"` |
