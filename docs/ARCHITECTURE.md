# 系统架构

> 最后更新：2026-10-16

## 组件

| 组件 | 职责 |
|---|---|
| `frontend/` | React 19 / Ant Design 6，查询、历史、代理管理、SSE、分页和 Excel |
| `backend/app/main.py` | FastAPI、任务入口、结果与设置 API、静态前端 |
| `backend/app/worker.py` | 数据库任务领取、租约、恢复与独立子域名 worker |
| `backend/app/collector.py` | 企业来源并发、投资逐层遍历、实时投递 ICP |
| `backend/app/proxy_pool.py` | 代理 URL 解析、工信部连通性检测、连接池、轮询与故障冷却 |
| `backend/app/hunter.py` | Hunter URL-safe base64 查询、受控积分请求、余额与代理记录解析 |
| `backend/app/hunter_proxy_pool.py` | Hunter 拉取、并发探测、自动复检、清理与后台调度 |
| `backend/app/providers/` | 天眼查企业数据源，统一通过手动代理池发送业务请求 |
| `backend/app/icp_budget.py` | PostgreSQL 代理入口预算、在途租约与共享冷却 |
| `backend/app/miit.py` | ICP 分页、固定入口会话、限速、完整性、缓存与保存 |
| `backend/app/subdomains.py` | 候选来源、DNS 验证、泛解析、HTTP 探测 |
| `backend/app/repository.py` | asyncpg 持久化与 SQL 迁移 |
| `backend/app/event_hub.py` | PostgreSQL 提交后通知驱动 SSE |
| `ymicp` | 工信部认证与查询适配，aiohttp-socks 支持 SOCKS5 |
| PostgreSQL 16 | 任务队列、结果、配置、租约与缓存 |

## 手动代理池

`manual_proxy_nodes` 保存协议、主机、端口、用户名密码、启用状态、检测状态 / 延迟 / 错误。`enabled` 是用户意图（只有手动启停 / 删除会改），`status` 是健康（只有探测会改）：`configured` / `testing` / `ok` / `error`（仍参与选路）/ `dead`（连续失败达阈值，不参与选路）。迁移 `033_manual_proxy_pool.sql` 增加 `socks5` / `socks5h` 协议；迁移 `046_proxy_health_semantics.sql` 拆分两套状态并一次性修复旧 429 处理误停用的入口。

检测通过代理 GET `https://beian.miit.gov.cn/`，不发送认证或企业参数；该网站正常的 HTTP 521 JavaScript Cookie 验证页也属于连通。认证 API 需要完整会话，不能用未认证 GET 的 403 判定代理失效。TLS 证书必须通过校验。API 不访问出口回显站点，检测延迟仅计算网络操作，等待预算不计入延迟。旧出口字段仅保留历史兼容，不参与准入或限流。

`require_proxy_urls()` 接受 `enabled` 且 `status <> 'dead'` 的入口，`error` 排在 `ok` 之后仍参与选路；没有可路由入口时按“全部手动停用 / 全部 dead（带恢复秒数）/ 未配置”给出可诊断错误；全部冷却只在设置页提示“N 秒后恢复”，因为冷却中的入口仍留在池里等待，不会让查询立即失败。API 创建任务前检查，worker / collector 执行时再次读取配置。设置 API 仅返回 `has_password`，错误信息中的认证 URL 脱敏。更改代理地址或认证后需重新检测；探测永远不修改 `enabled`。

`POST /settings/manual-proxies/batch-import` 校验文本 / JSON 并批量插入，数据库唯一键跳过重复而不覆盖原行；响应含新增 / 重复 / 无效数量、脱敏错误，以及 `deferred_cooldown` / `notice`。`only_healthy` 只删除明确 `400/404/502` 的新候选；`429` / `409` / `503` 属于暂时无法判断，新节点保留为 `configured` 供冷却后复检，既有条目永不在此流程删除。`batch-delete` 仅按所选 UUID 删除代理，不删除预算历史。两个入口均位于 `/api/v1` 下。PUT 编辑默认 `keep_password=true`，URL 未携带新密码时由 SQL 的 `COALESCE` 保留原密码；URL 未携带 username 且未显式 `clear_password=true` 时也保留原 username，避免只改端口后变成 `:secret@host`。只有提供新密码 / 新 username 或显式 `clear_password=true` 才覆盖；`clear_password=true` 与 URL 新密码同时出现按矛盾输入返回 422，`keep_password=false` 与 `clear_password=true` 可同时使用并执行清空。手动代理 URL 默认拒绝环回、链路本地、云元数据与内网目标；`PROXY_ALLOW_PRIVATE_ENDPOINTS=true` 仅供确有内网代理的部署。

企业数据源按出口隔离客户端：天眼查的 `_clients[route]` 为每条出口持有一个 `AsyncClient`，请求前先选出口、再用该出口的 client 发送，投资预算票与既有冷却以同一出口为键；处于冷却的出口会被新请求跳过。保留既有50/min规划预算及账本。搜索遇到裸302004、明确登录、HTTP401/403 仍抛不可重试异常并停止本次调用。投资页把这四类响应视为本页在该出口的拒绝：`_InvestmentPageState` 记录轮次和逐出口证据，`_send` 在等待 allocation lock 前写本页暂停并冷却出口，`_request_investment` 随即换下一个可用出口；整轮被拒后按60秒起、翻倍到600秒退避重排。页面最多执行8个有请求轮次或30分钟硬截止（先到先算；截止覆盖预算领取、allocation lock 等待和真实发送，截止后不再领取新票或发送新包）；只有每个当前 tyc_ok 出口在本页最近10分钟内都有至少两次明确拒绝才以 `denials_persistent` 结束，否则上限到期以 `retry_budget_exhausted` 结束并明确标记证据不完整。`TianyanchaInvestmentPageExhausted` 携带逐出口拒绝证据、`skipped` 列表和 `in_flight` 列表。`skipped` 逐项含 scope、reason、http_status、delay_seconds、asked_before、sent、observed_at；reason 为 `not_asked` / `paid_but_not_sent` / `sent_without_denial` / `in_flight_before_deadline` / `egress_cooldown` / `investment_cooldown` / `budget_deferred`。被跳过出口不计作拒绝证据；跨截止的在途 302004/401/403 进入 `in_flight` 并标 `in_flight_before_deadline`，只作诊断，不进入拒绝证据。429保留完整Retry-After（含HTTP日期和超过900秒的等待），本次调用停止；拒绝不伪造配额连击或成功。不能把整份路由列表交给 `ProxyPoolTransport`：它在内部轮询所有出口，记账出口与实际出包出口会不一致。

子域名各来源按所选区域使用检测成功的手动代理，HTTP 探测使用同一手动池；客户端（`ProxyPoolTransport`：每入口最多 8 条连接、60 秒 keepalive，连接失败冷却 15 秒，只在已配置池内恢复，429 不触发传输层轮换）；不再先直连再代理兜底。DNS 验证使用系统解析器。

## 服务端授权清单与本地管理通道

`ProxySettingsPage` 默认展示节点与近期结果，来源、Hunter 规则和调度收进设置。页面通过 `GET /proxy-pool/inventory` 获取安全状态与数量；普通 HTTP 页面显示关闭，受保护管理页面启用按钮。不展示 / 上传节点清单，不读取或打包管理密钥，旧深链接继续可用。

`app.proxy_inventory_admin` 是唯一 opt-in 启动入口：先校验 `PROXY_INVENTORY_FILE` 为运维预配置的 root / 进程所有、普通文件、只读挂载且 <=1 MB 的有效 JSON，再创建进程所有的 0700 目录 / 0600 Unix socket，最后启动原 API 应用。无 TCP listener。ASGI 包装器只给真实 Unix transport（server/client 均为 None）附加不可由 HTTP 参数设置的内部管理标记；误把包装器放到 TCP 也不能获取权限。socket 文件权限限定本地管理账号，SSH 管理员可将其转发到本机 loopback，Host / Origin / Fetch-Site 校验拒绝跨源、CSRF 和 DNS rebinding。

`POST /proxy-pool/sync` 先校验管理通道身份，然后只接受 mode=add|recheck；客户端提交节点、reference、清单路径、探测目标等字段一律拒绝。之后从配置文件重新加载整个快照并校验格式、逐项权属 / 明确授权记录与来源标签，规范化 IP / SOCKS5 别名、去重，再调用已有持久池操作。权限拒绝、无配置、无效 / 可写挂载、非法参数均不取 repository 或发探测；空清单直接返回零计数及 run_id=null，不读库、不写历史。

`AuthorizedInventory` 仅由服务端文件解析得到；add 只处理缺失项，recheck 只处理清单交集，继续复用原 `ProxySourceService` 检测 / 期限 / 租约 / 冷却 / 能力验证，不修改来源、预算或采集调度逻辑。CLI `app.proxy_inventory_cli` 与按钮使用相同 JSON 请求；CLI 只能连接本地 Unix socket，不支持远程 HTTP 地址或客户端清单，没有经公网明文发送密钥的问题。

非空操作的脱敏计数仍复用 `proxy_source_runs` 终态行（phase=inventory_add|inventory_recheck），不进入 worker 来源队列，不存原始 URL、密码或 reference。顶层 errors 保持数字计数，summary.errors 保留安全说明。失败可部分落库并允许重试，不清预算，不删除清单外节点。无新增表、迁移或账号系统。

## Hunter 自动代理池

`hunter_proxy_queries` 保存语法、名称、页数、每页条数、启用状态、`running_at` 租约以及最近一次拉取的命中数和上游 `total`。`proxy_pool_settings` 是单行策略表，保存拉取 / 复检间隔、探测并发、失败阈值、清理天数、最近任务时间和错误；Hunter Key 统一通过 `repository.get_hunter_api_key()` 解密 `subdomain_source_settings`，旧表秘密列事务迁移后清空，不保留可独立更新的副本。

迁移 049 扩展节点的能力、健康、来源及探测租约；051 增加 Hunter `in_flight` 与端点 `rejected` 统计、手动入口 `tyc_ok / tyc_checked_at`，清理旧 dead 展示行和废弃配置；057 增加 `approval`、`hard_fail_count`、池节点 `tyc_checked_at`，并把既有墓碑冷却封顶到 6 小时。新公开 / Hunter 候选先进入有界探测管线，`save_verified_proxy_candidates` 只把具备 `global_ok` / `icp_ok` / `tyc_ok` 至少一项的候选写入或更新池并自动准入；已有节点单次超时不删除，先递增 `fail_count` 并按 15 分钟复测，连续 3 次连接级硬失败才 `dead` 并写墓碑。稳定 UUID 保证首次 ICP 准入检测与入池后的业务使用同一预算键；批量保存按 `endpoint_key` 一次预取，避免逐行 SELECT 和并发主键冲突。已有未到复检期的健康节点只补来源关系，不重复测活。

`proxy_sources` 只保留 MaximilianFeix 高产聚合渠道与 Hunter。源任务仍使用 SKIP LOCKED、120 秒租约、25 秒心跳与 token fencing；通用探测另有 30 秒租约续租，避免大批量超过 120 秒后结果被静默丢弃。端点并集独立统计新增、已存在、墓碑跳过与测活拒绝，拒绝候选不伪报新增；历史记录保留 30 天。顶层 `proxy_source_runs.stats` 每轮只由本轮 `per_source` 与端点并集重建，不继承上一轮失败、HTTP 200 / 304 或延迟字段；多源运行时没有单一语义的 `http_status`、`p50_ms` 不会取某一个源的旧值。

配置来源命令复用 inventory 的内核 UDS 身份门禁，创建同一个 `proxy_source_runs` 队列，免费源优先执行；不读取 inventory 文件。Hunter 适配器复用 `ingest_candidates` 与运行 fencing，查询 claim 原子检查启用与到期，减少两个入口重复付费。`HUNTER_SOURCE_DAILY_MAX_POINTS=0` 默认禁止来源自动收费；非零时在共享账本原子预留处同时比较全部 `spent + page_size`，不创建额外额度、不清历史账本。运行摘要区分 `reserved_points`、`confirmed_points`、`unknown_charge_requests`，协议阶段与安全错误类别位于 `per_source`。

`proxy_sources.http_cache` 保存最多 4 MiB 的目录正文及 ETag / Last-Modified / SHA256；旧的仅验证器缓存先无条件拉取一次。304 或相同内容重新提供候选，已有健康节点复用，冷却未到期跳过，过期候选再验证。来源失败退避按间隔倍增、上限一天，Retry-After 更长时优先；修改间隔保留退避且重新计算 `next_due_at`，不改 enabled。迁移 055 按精确旧语句和标签替换为三个互斥 HTTP 端口分片，继承开关与分页，已有分片冲突不覆盖；自定义记录与预算不修改。

来源插件只负责候选，不访问业务目标。HTTP 清单通过已检测代理拉取，10 秒总预算、4 MiB 解压后体积上限、最多 30000 条、禁止重定向 / 自定义 URL；ETag / Last-Modified 与内容摘要复用未变清单正文，健康状态和墓碑避免重复探测。仅接受无凭据的公网数字 IP，拒绝私网、环回、链路本地、组播、非法端口与主机名，避免候选 DNS 重绑定。403 / 429 不进行 v3 回退或代理轮换；来源 429 按 Retry-After（至少 60 秒）推迟再刷新。

两级探测使用容量 2000 的有界队列，worker 宽度按 `proxy_pool_settings.probe_concurrency` 收敛（S1 默认不超过 40、S2 不超过 16），单 IP 同时最多 2 个。S1 默认 4 秒（`PROXY_PROBE_S1_TIMEOUT_SECONDS` 可配）校验真实代理协议，只对瞬时连接错误重试 1 次；S2 默认 6 秒验证严格 TLS 与双目标 HTTPS 内容，累计延迟默认不得超过 8000ms。`global_ok` 不再是 `icp_ok` / `tyc_ok` 的前置通行证：海外目标失败或地域不是 `cn` 时，对 HTTP / HTTPS CONNECT / SOCKS5 独立尝试 `beian.miit.gov.cn:443`，通过后进入 ICP / 天眼查检测；SOCKS4 仅通用。ICP 官网检测持有 `SharedIcpLimiter` 页面租约并逐次消费 HTTP 预算，不做 ICP 出口回显；天眼查检测复用 `AnonymousTianyancha` 客户端头、`search_payload` 和 `parse_search_response`，以固定无实体匹配关键词、pageSize=1、5 秒超时发一次原 V4 POST，绕开业务重试 / 切换循环。合法空 companyList 可证明搜索契约可用，缺失该列表或仅有 token 不可通过；419 / bannedLocation 不准入。单条 TYC 失败只清 `tyc_ok` 并记录错误，不抛出终止整批；429 / Retry-After 用批内共享事件跳过后续 TYC，同时保留 global / ICP 结果。

`tyc_ok` 只由真实成功响应授予。405 / 网络 / schema / 裸302004持久化未知，地域 / 明确登录 / 访问拒绝为未通过，二者均保持false，不改变通用健康、失败次数或用户enabled。复用 `tyc_checked_at` 记录每次真实尝试，日期不代表通过；池节点同样在 057 获得该列。后台每轮只选一个到期既有入口，失败结束本次检查；默认 6 小时基线加每入口最多 30 分钟确定性抖动后允许正常复检。429 的诊断含解析后 Retry-After，`tianyancha_retry_after` 优先读 `tyc_checked_at`，池节点回退 `last_probe_at`，在 API / worker 跨进程约束本入口后续检测。批量 TYC 检测并发不超过 `PROXY_PROBE_TYC_CONCURRENCY`（默认 3）。移除基于任意 `last_error` 的无限期全池锁，旧 GET405 / V3 等错误也能按到期时间经当前契约复检、由真实成功清诊断并恢复准入；不会在一次受限调用内换入口或端点。

新测通节点自动 `approved=true`；`approval` 列把用户意图与探测健康分开，人工拒绝写 `deny`，后续成功探测不会静默改回允许。路由按 `global_ok` / `icp_ok` / `tyc_ok` 分离，并优先低延迟入口；天眼查不再仅凭 ICP 成功分配入口。SOCKS4 在 ICP / YMICP 路径硬拒。天眼查单页遭 419 时长冷却问题入口，并有界切换健康入口重试；总请求上限 80，企业遍历宽度 `min(上限,max(16,健康出口数*2))`，单企业分页窗口 `min(12,max(4,健康出口数//3))`，单出口投资 50/min 预算不变。

Hunter helper 统一 URL-safe base64、is_web=3 和无时间范围请求，但上游仍可能按权益积分计费。40204 不等于免费积分用尽。发送槽和日账本跨代理 / 子域名共用；观测前记录累计预留 / 在途检查点，校准时扣除旧在途与新增预留，并保留每日累计预留上限。崩溃的未知收费仍保守计费，不因余额刷新或重启清账。

迁移 053 只增加 Hunter 账本 `confirmed_spent` 与 `settlement_adjustment`，不回填或清空历史预算。`reserved` 累计本地预留，`spent` 保守占用含在途 / 未知收费；`consume_quota` 明确消耗才增加 `confirmed_spent`，已知零扣费 40201 或明确部分消耗可修正本次占用。余额检查点保存 `(budget_day,reserved,in_flight,settlement_adjustment)`，同时扣除新增预留和期间发生的结算差额；若返回时已跨 UTC 日则丢弃，不修改任一天账本。预留返回原预算日，两个消费路径在 finally 用该日结算；原行缺失或在途不足明确报错，不能用当天行兜底或静默漏记。错误释放查询租约；未知结果保留保守占用。

迁移 054 增加 `balance_debt`，保存有效余额减去检查点关联的保守占用后低于零的差额。旧实现只把结果截为零，退款会凭空补回已被快照否定的余额；现在结算先在 `remaining-balance_debt` 上扣实际与预留的差额，再截为非负可用余额并受剩余日限约束。快照、预留和结算仍是原子 SQL；新快照重新计算差额，允许正常充值校准，但不清未知消费或日限。升级对旧零余额且仍有在途的行保守预置差额，等待新有效快照恢复精确值，不修改历史消费。

Hunter 发送前拒绝空输入与超过 5 个 OR 的查询（引号内容不算操作符）。`HunterError` 携带业务码、已知消费数和退避时间；展示保留脱敏 message。代理池与子域名两入口的 HTTP / 业务 429 均写 `hunter:<SHA256(key)>` 的共享冷却，取 60 秒、Retry-After 与响应明确等待的较大值并结束当前调用；子域名保留来源冷却和 RATE_LIMITED 分类。正常业务的天眼查搜索使用原 V4 POST，405 抛不可重试的 `TianyanchaRequestError`，不触发重试、连接轮换或出口冷却；能力检测共用该契约并采用单次发送。默认 HTTP 常用口查询由迁移 055 按精确匹配拆成互斥分片。

## 企业与 ICP 数据流

1. `POST /api/v1/collection-runs` 检查可用代理，创建排队任务并立即返回。
2. worker 通过租约领取任务，无跨任务企业查询锁。明确以公司类型结尾的完整企业名称先投递根 ICP，与企业搜索并行；简称等输入仍等待来源确认。后续投资主体实时投递并去重。
3. 投资按层处理，保证共享企业按最浅深度继续穿透。各来源请求共享进程并发上限，分页核对唯一主体数。持股比例缺失（`holding_percent is None`）按“比例未知”保留（`holding_percent=NULL`、`holding_unknown=true`）并继续穿透，不再静默丢弃；上游属性缺失属于数据本身特征而非执行失败，不写入 `_coverage` 失败、不写入 `run.error`、不计入 `incomplete_items`，仅通过 `unknown_holding_percent_count` 暴露非阻塞统计；多条真实投资报错按来源聚合为精炼摘要。
4. ICP 名单从 `stream_seq` 增量读取，生产者结束后全量核对，避免事务提交顺序导致漏投递。
5. ICP 先读取完整且未过期的企业缓存，未命中企业进入滚动队列。
6. 每入口默认 1 个本地调度槽位（可配置 1～8，工作线程数最高 256、实际随健康池收敛）；槽位真正按出口 URL 去重计价，展开车道不会放大 5 页 / 8 秒。完整候选代理列表与线程数分离。优先健康且有成功记录的入口；首选忙或冷却时选择其他就绪入口；入口释放、轮换或延后时唤醒等待协程，重新计算可用入口及最早调度时间。预热未完成的 lane 不参与选路。 调度器构造时从运行时配置的 `cooldown_seconds` 恢复每个出口的初始 `cooldown_until`；新进程/新任务会在构造快照上避开已冷却入口，省去一次本地适配器 `IcpProxyCooling`/defer 往返。之后新增或延长的冷却仍以 PostgreSQL 预算和适配器拒绝为权威。运行中有积压时按 `ICP_RUNTIME_ROUTE_REFRESH_SECONDS` 用轻量 `get_proxy_runtime_config` 重读入口资格；新增入口在原 probe / warmup 通过后追加 lane，撤销入口只停止新派发并让在途页面收尾，旧入口本地的预算标识 / 已用计数 / 间隔 / 租约 / 健康 / 冷却不清零。健康按出口 URL 保留：scope 变化或删除后重新加入不会把旧 `dead` 直接复活，重加不等于恢复，仍走既有恢复探测。未验证入口的瞬态 probe 失败按每入口有界退避重试，明确权限 / 校验失败不重试且其 route 级停止状态跨普通刷新 / 删除再加入保留；已验证入口行为不变。入口激活以 route + budget scope + 生命周期代次为 token，probe / warmup 的 ready 回调及完成点都校验 token；scope 变化、撤销或重加令旧 token 失效，新身份重新探测。新增 / 重加 / scope 变化入口在 warmup 启用时只通过 on_lane_ready 或 warmup 完成激活，初始入口保留原流水线。最新快照回到当前 scope 时撤回 stale pending；old→new→old 回切在 release 时不会误套用 new，仍保持当前 old 身份的预算/在途归属。
7. YMICP 会话键是 `pool_{代理地址摘要}_{车道}_{代次}`，不含任务 ID，因此后续任务复用同一代理的认证连接；分页恢复或页面失败会立即刷新代次（新会话键）并解绑该公司的车道偏好，不再等 `_page_sessions` 的 180 秒 TTL。车道写入会话键是必须的：YMICP 在同一会话上串行执行，并按 (代理, 会话, 路径, 应用, 页码) 合并同页在途请求，两个企业共用会话键会拿到同一份数据。
8. 每个去重后的出口维护 `healthy / suspect / dead` 健康状态，**只有连接级失败**（TCP 连不上、`ConnectError` / `ConnectTimeout` / `ProxyError`）才累加连续失败；429（任意文案，含共享冷却）、403 / 5xx、创宇盾、页面超时、JSON 异常只降级为 `suspect`（仍可选，排到队尾）并换出口。连续连接级失败 3 次后 `dead` 且选路跳过，成功即清零连击，连续成功 2 次恢复 `healthy`；连续失败计数超过 `ICP_EGRESS_FAILURE_DECAY_SECONDS`（默认 300，30～3600）后视为 0，不跨轮次累积。`dead` 后首次恢复探测在 60 秒（`ICP_EGRESS_PROBE_FIRST_SECONDS`），失败按指数退避（60 / 120 / 240 …）到 `ICP_EGRESS_RECOVERY_SECONDS`，探测成功立即恢复 `healthy` 并清零计数。全部出口不可路由（`dead`）时先由等待者同步做一次全量恢复探测（每个出口一次，20 并发），探测出可用出口就继续；探活成功会把 `dead` 出口恢复为 `healthy`。仍全部不可路由才抛 `IcpEgressUnavailable`：错误信息写“连续失败达到阈值”，sweep 有通过项却因后续连接级失败没能留住时写明“其中 M 个探活通过但没能留住”，不再一律写“均不可用”；不死循环、不静默返回空、也不会让排队企业各探一遍。一次真实 429 只冷却，第二次真实 429 将对应入口在本轮隔离；共享通知不计次数、不隔离入口，恢复选路之前仍严格执行全局冷却，避免单个坏出口拖垮健康池（2026-12：70 个出口在负载下逐个被 429 retire，sweep 刚探活 67 个又被下一次请求 retire，`live_egress_count()` 归零，2546 家排队企业全部失败）。
9. 车道分配前对被选出口做同样的廉价探测（TCP 3 秒 + 工信部首页 8 秒，接受 200 / 521），失败立即重试一次，两次都失败才记一次失败；探测与页面请求一样领取页面租约并计入共享预算，每个重试也单独领取预算。探测失败只把出口降级为 `suspect`，只有 TCP 段失败才计入 `dead` 阈值；探测的 HTTP 层超时 / 非 200-521 与页面超时、429、403/5xx、创宇盾都只降级、不增加 `dead` 计数（`page_kind=cold/warm` 只作诊断，不再影响判死口径）。并发不超过 `ICP_PROBE_CONCURRENCY`（默认 20，与 `ICP_WARMUP_CONCURRENCY` 的预热预算分开）。探测的目的仅是避免挂死的代理吃掉 30 秒页面超时，不改变 5 页 / 8 秒和 0.4 秒完成间隔。预热流水线复用同一批 live 出口，`dead` 出口不再预热。
10. 本地按入口预节流，YMICP 按 `proxy:节点UUID` 原子领取数据库预算。`ICP_PROXY_CONCURRENCY_PER_NODE` 只展开会话车道；调度器的 `used` / `cooldown_until` / `health` 始终按**出口 URL 去重**索引，重复路由不会把 5 页 / 8 秒变成 10 页 / 8 秒。迁移 036 / 037 增加连续失败次数、平滑间距与最后开始时间；默认统一平滑已由迁移 040 撤回。创宇盾连续失败递增冷却 8 / 16 / 24 / 32 秒起、每次增加 8 秒，成功清零连击；037 曾将入口 `pace_seconds` 默认设为 1.6，040 已恢复默认 0，仍保留操作结束后 0.4 秒及 5 页 / 8 秒约束。入口冷却立即返回 `proxy_cooling`，后端切换入口且不计入实际页面重试；真实 429 写全局冷却，并按匹配的节点身份累计次数，第二次才在本轮隔离该入口；SQL 领取阶段继承冷却的入口不会被隔离。
11. 唯一 ICP 行数严格等于 `total` 才成功并替换完整缓存；失败与缺页保留有效行，标记 partial / failed。

内部 API → YMICP 不经过外部代理。代理 URL 和 `X-Workbench-Proxy-Token` 传给内部服务，YMICP 校验后通过对应代理访问工信部。SOCKS5 的 aiohttp connector 使用远端解析；代理认证不会被会话键替换。

ICP 单页大小 26，保留有限恢复、80 秒企业预算、45 / 30 秒冷 / 热页超时；不按默认 50 页截断。缓存键是精确企业全称，版本、有效期和重新去重后的唯一数均须匹配上游报告总数。

## 跨进程入口预算

历史迁移 039 曾将实际 HTTP 完成间距收紧到 3 秒；迁移 040 已撤回统一等待并把默认 `pace_seconds` 恢复为 0，保留所有历史额度、租约和冷却。当前健康入口按滚动 5 次 / 8 秒、完成间隔 0.4 秒调度，受拦截入口仍可应用退避间距。验证码认证最多复用 5 次并预留 5 秒发送时间。同一入口第二次真实上游 429 时本轮调度隔离相应入口，待查队列在共享冷却结束后恢复，默认最多 6 次共享恢复；等待在单企业超时预算之外，仍持续续租整个任务。命中**全局冷却**（`IcpRateLimited` / 入口冷却）时企业不算失败：它回到队列保持 pending，冷却结束后重跑；重入队次数由 `ICP_COOLDOWN_MAX_REQUEUES`（默认 3）限制，超限才以“全局冷却重试 N 次后仍失败：<原因>”记失败，企业行仍是 pending 可补查。重入队发生在**同一轮队列尚未跑完**时（不消耗企业级重试次数，也不计作二轮补查）；`ICP_COMPANY_RETRY_ROUNDS` 的整轮补查发生在主队列排空之后、只针对仍失败且 `retryable` 的主体，两者是先后两件事。

迁移 038 增加实际 HTTP 请求时间窗与最后完成时间；认证、JS 验证、验证码、查询和检测逐次调用 `claim_icp_http_budget`，按 5 次 / 8 秒、完成后至少 0.4 秒间隔限制。HTTP 领取必须携带当前页面租约，ContextVar 将租约传递到请求边界；页面租约的续期、动态全局上限、429 全局冷却继续生效。内部子请求不会再藏在一个页面计数下。共享冷却拒绝与实际上游 429 分开传递，只有实际返回 429 的入口隔离。

YMICP 的连接可持续复用，认证仍独立遵守有效期：验证码认证复用原有 20 秒缓存期限，token 采用上游返回的过期时间；不会因连接持续使用而无限续期。临过期约 8 秒内或达到第 4 次使用时，在同一入口数据库额度内主动续期，避免下一页落入冷握手；429 仍进入全局冷却。

有实时 ICP 查询时，worker 对 ready 入口调用 YMICP 内部 `POST /internal/warmup`，把 JSL + 验证码预写入 `_page_sessions`（会话键与查询车道/代次 `pool_{route_key}_{lane}_0` 对齐，同一出口的车道串行预热）。预热与查询一样领取页面租约并计入 HTTP 预算；已暖会话直接复用，预热失败只记日志不阻断查询。预热是流水线：每条车道预热结束（成功或失败）立即激活，查询队列立刻消费，剩余入口继续在后台预热；预热任务异常时统一激活全部车道，避免企业队列永久等待。页面结果通过 `diagnostics` / 日志字段区分 cold/warm，并带上认证年龄、uses 与分段耗时。

主队列（含轮内企业重试）结束后，仍失败的主体进入至多 `ICP_COMPANY_RETRY_ROUNDS`（默认 1，0 关闭）轮补查。补查复用同一调度器：失败入口的代次已被 `rotate` 抬升，候选排序优先失败次数少、已成功过的入口，因此不会固定撞同一个坏出口。两轮后仍失败才计入 partial；最终状态写回 `icp_company_queries`，`reason` 带「二轮重试仍失败」。

`GET /api/v1/collection-runs/{id}/icp-companies` 的 `counts` 同时给出互斥终态计数：`pending_state_count`（pending / running）、`complete_state_count`（有记录）、`zero_state_count`（明确 0 条）、`failed_state_count`（incomplete）、`unknown_state_count`（旧任务未核验），五者之和等于 `all_count`。`Repository.icp_company_states(run_id)` 提供同样的按任务完成度查询。

迁移 034 建立预算表，035 增加通用领取函数，036 增加入口恢复与平滑发送字段 / 逻辑。当前键为 `proxy:节点UUID`，global 行保存 429 冷却；短事务行锁原子检查窗口、间隔、租约与动态全局上限。网络操作和等待不占数据库连接或事务。

预算在 YMICP 实际执行页面操作前领取，包含该页面所需认证；操作结束时更新最后一次计时，确保慢握手后也不会立即连续发下一页。租约默认 120 秒、每 20 秒续租。旧持有者只能凭自己的 UUID 续租 / 释放；进程死亡后过期可重新领取，进程重启不删除请求历史或冷却。

浏览器 / worker 断线时，YMICP 在途操作继续持有租约；内部 88 秒总预算到达后取消并等操作退出才释放。数据库不可用、续租失败或代理被停用时禁止查询。429 在释放租约前持久化，认证接口的 Retry-After 同样生效。

YMICP 不做出口验证，不按 TTL 重建认证。发出请求前复核入口身份、`enabled` 与 `status <> 'dead'` 状态；内层仅对验证码失败重试，连接 / 传输错误立即返回外层换入口处理。每家最终失败以 `icp_company_failure` 记录完整名称、运行 ID、尝试数和错误，避免失败详情只剩前三项。

所有 API、worker 和 YMICP 实例必须连接同一 PostgreSQL，先应用迁移 035，再使用新版本入口预算。旧 `ip:0.0.0.0` 和真实 IP 行保留历史，不再领取；升级前先结束在途任务，避免混用预算。用户确认代理独立出口；不进行出口探测，共出口别名须只启用一个入口。

YMICP 原生 `/create/task` 批量执行入口已停用，防止绕过共享预算；工作台的多任务与批量采集继续通过受控查询入口执行，YMICP 历史读取保留。

业务 429 入口保持隔离；取消固定 30 分钟门槛，无明确 Retry-After 时按同一入口的实际受限次数冷却 8 / 16 / 24 / 32 秒并继续每次增加 8 秒。真实业务成功后重置连击；官网连通成功不重置业务受限次数。明确的上游 Retry-After 优先，入口和全局取较长冷却，保留全部请求历史与租约；不会自动轮换代理硬绕过 429。

## Worker 生命周期

`app.worker` 启动后为每个后台循环建一个受监管任务（恢复过期租约、集合 worker × `WORKER_CONCURRENCY`、子域名 worker × `SUBDOMAIN_WORKER_CONCURRENCY`、代理池调度）。每一步的异常只重开该循环：退避 `WORKER_LOOP_RESTART_SECONDS × 连续失败次数`（上限 30 秒）后重跑，达 `WORKER_LOOP_MAX_FAILURES` 次连续失败才退出进程。数据库抖动不再拖垮整个进程，也不会把其他在途 run 一起取消。

SIGTERM / SIGINT 触发优雅退出：不再领取新任务，已领取的 run 继续跑到 `WORKER_SHUTDOWN_TIMEOUT_SECONDS`（默认 30 秒）；超时则取消并停止心跳，然后按 `lease_id` 把仍在 `running` 的任务用 `release_run` / `release_subdomain_run` 放回 `queued`（`lease_id` 置空后心跳无法再生效），最后关闭连接池。`release_run` 只对仍持有该 `lease_id` 的行生效，已被接管的任务不会被抢回。docker-compose 给 worker 配了 `stop_grace_period: 40s`，比优雅退出上限长，避免被 SIGKILL 抢先。

## 子域名与实时结果

- 新模块 `subdomain_engine/base.py, catalog.py, registry.py, collectors.py` 固定注册来源，AsyncIterator 逐页产出；`subdomains.py` 保留旧对外符号。目录标注支持 / 实验 / 退役，退役源不能派发，缺必填 Key 不出网。
- `pipeline.py` 根并发 5；整根生命周期共用 4096 容量 DNS 队列、128 异步 DNS 并发，DNS 有效结果即时合批写库；数据库结果充当独立 HTTP 队列（容量 128）的持久待办。HTTP 工人数按 `min(160, max(1, distinct_healthy_tunnels * 4))` 计算，进程共享 160 上限；兼容 facade 也走相同动态路径。`ProxyPoolTransport` 按入口摘要跨客户端共享 8 连接许可，响应正文关闭才释放；同一目标 host 串行、完成后至少 0.4 秒，429 的 Retry-After 冷却不换出口绕过。来源只等待 DNS 队列反压，不等待 HTTP；完成屏障等待所有来源、DNS、正在刷写的批次与 HTTP enrichment。`select()` 复用任务已加载的 runtime config，单源 `load_safe()` 的凭证故障降级为该源 `skipped` / `failed`，不会拖垮其它来源或整个 root。
- `dns.py` 使用 dnspython 原生异步系统 resolver，读取系统配置，A / AAAA 并行、CNAME / TTL 缓存、短负缓存、singleflight、临时错误重试一次；无 getaddrinfo 线程或 Alidns HTTP。根级与实际嵌套父级按三个随机探针检测泛解析；CDN 采用版本化 CNAME 后缀证据。
- `transport.proxy_routes` 对 pool / overseas_pool 调用 `require_proxy_urls(capability="global_ok")`，使用健康手动入口及已批准通用池，overseas_pool 加地域过滤。cn_pool 使用明确国内、已验证的手动入口与已批准 `icp_ok` 非 SOCKS4 节点；公开通用能力不提升为 ICP / 天眼查授权。地域先取已知 `region`，再取已知 `region_hint`，否则 unknown；049 保留池的 region，050 只给手动表增加 hint，不产生 SQL 列冲突。每来源 / 每页 / 测试通过 PostgreSQL `subdomain_source_state` 共享最小间隔与 429 冷却；Hunter 采集复用 `app.hunter.hunter_search` 的 URL-safe base64、无时间范围，并与代理池使用同一 `hunter:<SHA256(key)>` 发送槽。
- HTTP 存活 / 元数据逐跳限制授权域与 80/443，先解析公共 IP，再通过代理访问该固定 IP 并保留 Host / TLS SNI，防止代理端二次 DNS 重绑定；正文有限读取，只提取范围内名字，不保存正文。
- 来源缓存按版本与 auth_scope 区分，匿名 Netlas 不复用 Key 权限缓存；只有分页读完且无截断才缓存。来源统计在 `subdomain_run_sources` 记录结构化状态与安全错误；worker 由结构化完整性决定 partial，不依赖中文警告内容。
- `subdomain_sources.py` Fernet 加密源级秘密，envelope 绑定 source_id；公开字段独立保存。PATCH / DELETE 原子 revision CAS，If-Match 过期 412；临时凭证测试不保存，过时测试不能覆盖新配置。旧设置与 Hunter 池统一读加密入口。`Repository.get_runtime_config()` 通过 `legacy_settings()` 的降级只读取 FOFA/Hunter；主密钥缺失或密文损坏只返回空凭证 + `credential_error`，绝不阻断企业采集、ICP、代理池、设置页或 worker 循环。源目录逐源捕获解密错误，只把该源标为 `configured=false` / `blocked_reason=credentials_*`，清空凭证后仍可自助恢复。`/api/health` 只读返回 `credentials_key_ok`；`/api/v1/proxy-pool/settings` 对凭证故障保留具体错误码。
- worker 同时核验引擎 `CollectionWarnings.incomplete` 与 `subdomain_run_sources` 的持久完整性；旧无类型警告保守判为不完整。总览就绪聚合同时核验 approved、能力、地域、停用与预算冷却，不将未批准候选计入可路由。
- 关系、ICP、子域名结果与状态变更触发 PostgreSQL NOTIFY；SSE 按 stream_seq 合并 DNS / HTTP 更新。页面首开只读一页，完成后分页，导出再拉全量；保持列表与详情互斥。

## 主要表

| 表 | 内容 |
|---|---|
| `collection_runs` / `subdomain_runs` | 请求、状态、进度、错误、时间与租约 |
| `entities` / `relationships` / `results` | 企业、投资与 ICP / 来源结果 |
| `provider_sessions` | 历史登录 Cookie 与有效期（当前无读写，仅保留既有数据） |
| `manual_proxy_nodes` | 代理协议、地址、认证、`enabled`（用户意图）、`status`（健康：configured / testing / ok / error / dead）、工信部检测延迟、连续失败计数与错误；历史出口列不再使用 |
| `proxy_pool_nodes` | Hunter / 手动自动池节点、来源语法、active / probing / dead、延迟、成功失败计数与清理时间 |
| `hunter_proxy_queries` | Hunter 查询语法、页数 / 每页条数、启停、拉取租约与最近命中 / total |
| `proxy_pool_settings` | 拉取 / 复检间隔、探测并发、失败阈值、清理天数与最近任务状态 |
| `icp_company_queries` | 按任务与企业保存待查 / 运行 / 完整 / 不完整状态、数量、尝试与原因 |
| `icp_egress_budgets` | 各入口请求历史、入口 / 全局冷却、在途租约 |
| `subdomain_api_settings` | 旧接口兼容表；050 应用事务迁移后秘密列清空，不再作为配置真相 |
| `subdomain_source_settings` | enabled、proxy_mode、公开字段、Fernet 密文、配置与凭证 revision、安全 last_test |
| `subdomain_source_state` | 跨任务 / 进程每来源请求间隔与共享冷却；换 Key / 重启不清零 |
| `subdomain_run_sources` | 每根 / 来源页数、请求、候选、缓存、覆盖、完整性与安全错误，写入校验任务租约 |
| `icp_company_cache` | 经数量证明的完整企业 ICP 快照 |
| `subdomain_results` / `subdomain_source_cache` | DNS / HTTP 结果、sources 并集、stream_seq、CDN / 泛解析证据与按 auth_scope 隔离的完整来源缓存 |

停止任务释放租约并收拢采集协程，保留已保存结果。API 不提供账号体系或租户隔离，只应部署在本机或受控私网。

## 主体状态与备案补查

迁移 `048_scan_telemetry.sql` 增量加入 `scan_stage_items`，以 `(run_id, run_kind, stage, item_key)` 唯一保存工作状态和尝试数。重复页重试更新同一项，完成数不按尝试累加；`_producer` 表示投资生产封口，`_coverage` 保留 total/分页核验缺口。删除 run 的触发器清理遥测。`manual_proxy_nodes.last_ok_at` 保存历史成功证据，瞬时 error 不清除；未经验证的手动入口需先探测成功，YMICP 同时认可 active 持久池入口，且与 backend 使用相同 `proxy:{id}` 预算键。

`ScanTelemetryRepository` 的只读聚合由 `routes_overview.py` 暴露冻结 schema v1。discovery / investment 来自工作账本，ICP 来自主体状态表，persist 来自结果表；子域根域进度及 DNS / HTTP 计数来自既有 run/结果表。投资与 ICP 的完成吞吐取最近 30 秒的唯一项；总览是 run 生命周期平均速率。未开放的内部 DNS 候选/HTTP 队列与耗时不作估计，未知总量为 null。全局池健康只读表与当前预算租约，不做出口 IP 或网络探测。

阶段 `status` 独立于 run 终态判定：发现需完成已选来源，投资需完成已观察分页并有生产封口且无覆盖缺口，ICP 需封口并核对主体状态，落库只确认已保存的行。企业 `producer_sealed` 来自成功的 `_producer`、成功终态或目标集合固定的 ICP 补查，启动失败不再被视为生产封口；生产者异常退出时原有遥测项记为 failed，不再在 finally 中伪造成功。`not_started` 表示非成功终态没有执行证据，`pending` 表示尚未执行，`cancelled` 表示已开始但未完成且被取消，`unknown` 保留成功历史或已有结果但缺少阶段遥测的历史；后续错误不会覆盖已证实完成的阶段。`_icp_span` 可证明零主体时收集器已启动，但其 finally 标记不能证明成功零结果，排队项本身也不能证明执行。此判定不新增表或业务写入。`fields` 仅控制投资遍历，ICP 消费者始终启用；补查按 `icp_retry_of` 跳过发现和投资，不能把继承的 fields 或结果行当成重新执行证据。

进度 v1 增量提供 `completeness.details[]` 和 `PipelineStage.source_counts`，旧字段、路由与历史任务状态保持兼容。企业发现的单位是来源；投资工作键为 `provider:company:page`，覆盖键为 `provider:company`，只读聚合用完整键匹配，排除已有失败页覆盖的 `_coverage.failed`，没有失败页的总量核验缺口仍单独计公司数。ICP 仍按 `icp_company_queries` 唯一主体计数，不与投资页跨阶段去重。

子域来源明细来自 `subdomain_run_sources` 的 `(run_id,root_domain,source_id)` 唯一终态，不累计重试次数；按已选来源与根域补出未记录执行，作为 pending 证据，不写回数据库。阶段主计数仍以 root 为单位，failed 也是受影响根域数，`source_counts` 则以执行次数区分 complete / partial / failed / skipped / cancelled / pending / running / missing。根域处理完但来源有缺口时阶段为 incomplete，缺少历史来源证据为 unknown；字典模式不要求来源证据。兼容标量在子域取受影响根域、执行缺口与历史警告数的最大值，避免直接相加重复证据；它不是独立缺口或主体总数，前端只展示分单位 details。无法关联的警告保守保留，单列“可能与来源重叠”，不解析中文警告以猜测来源身份。

企业 / 子域 SSE 满批立即续读，终态直到空批才发送带 watermark 的 done。运行态转终态先从零重读一次，解决序号先分配、事务后提交导致的低序号遗漏；这是幂等快照重放，不是新的事务 outbox 或进程重启检查点。投资预算领取只在短数据库调用内持连接，等待与退避不持 HTTP semaphore。ICP 页面、认证、JS、探测仍由原共享 PostgreSQL 预算约束，认证诊断区分 initial / ttl / uses / route_change / upstream_reject。

每次投资请求先取得共享物理并发许可，再领取入口预算并立即发送；等待不持许可。ICP 缩容只依据明确 `auth_reason=ttl` 的可避免过期比例，initial、uses、未知慢页均不作为缩容证据。原始冷页比例单独记录；日志增加 `avoidable_ttl_expiry_ratio`。backend 默认冷页面 45 秒 / 热页面 30 秒，YMICP 默认查询硬超时 43 秒、预热 40 秒并受后端超时约束，避免慢握手在 28 秒被提前取消；慢冷页与超时后切出口不再施加 60 秒自损冷却，预热完成后才激活车道以避免与线上查询在 PostgreSQL 共享页租约上冲突。`route_wait`（独立超时 120 秒）与 `cooldown_wait` 不计入单企业 80 秒活跃查询预算。

`_icp_span` 每个 ICP 收集器只写入开始/结束两次，记录其真实阶段跨度。未记录阶段起点的 DNS / HTTP / persist `elapsed_ms=0` 表示无可用阶段计时，不能替换为整个 run 耗时。旧任务缺少投资工作账本时总量仍为 null；旧 HTTP 结果无法证明失败尝试数时不推算最终 total。

迁移 041 保存 `rate_limit_strikes`，默认冷却改为线性 8 秒递增，保留上游指定的较长等待；迁移 042 新增主体状态表和 `collection_runs.icp_retry_of / icp_retry_names`。补查 API 在同一事务内锁定父任务、去重进行中补查、复制投资与未选主体快照，校验名称属于父任务。worker 对补查仅执行 ICP 并跳过缓存读取与企业来源；父任务与原耗时不修改。主体接口服务端分页，不截断公司名；只有上游报告总数完整匹配（含 0）才进入 complete。

`GET /api/v1/collection-runs/{id}/icp-companies` 按 missing / pending / empty / all 分类返回服务端分页和分类总数；`POST /api/v1/collection-runs/{id}/retry-icp` 校验原任务主体并创建补查快照。历史中缺少成功证据的主体保留 unknown，明确 total=0 才进入无备案分类。

### 天眼查运行期代理快照

`Repository.get_proxy_runtime_config()` 复用原手动及持久池查询；`get_runtime_config()` 委托该接口并保留其它配置读取。worker 与同步查询把精简加载器传给 provider，刷新锁合并并发读取，成功或失败快照最多缓存一秒；能力写入不一定改变 updated_at，因此直接重算资格，保留原检测 CAS。刷新与投资预算选路共用分配锁；移除客户端进入退休队列，最后一个使用者负责关闭。共享额度和拒绝冷却独立于客户端生命周期。企业 frontier 与分页窗口滚动读取容量，缩容只停止补位，取消时回收全部子任务。没有新增迁移。

ICP 消费器在输入、缓存恢复、主体队列、`slot_wait`、车道、`route_wait`（不计入 80 秒活跃查询预算）、适配器请求和完整结果持久化边界记录单调时钟 span；`icp_company_failure` 与失败遥测清晰区分 `upstream_429` / `local_shared_cooldown` / `entry_cooling` / `route_wait_timeout` / `active_budget_timeout` / `waf_blocked` / `proxy_error` / `page_timeout` 来源，并发出 `icp_convergence_summary` 统计尾部收敛轮次与熔断原因；YMICP 在共享页面预算进入 operation 的边界记录等待及 operation/释放耗时。不增加表或 SQL，不改变租约释放与 5/8+0.4 秒规则。

AnonymousTianyancha 把投资拒绝保存在单页请求的 `_InvestmentPageState`：`paused` 是该页当前轮已拒绝的出口，`denials` 保存每个出口最近10分钟内的拒绝时间戳、匿名 scope、真实 HTTP 状态、errorCode、文案哈希和累计次数，`asked` / `skipped` 记录实际付票询问与因419、投资冷却或预算而未询问的出口及原因，`attempts` 是已付票的物理尝试数。拒绝在等待 allocation lock 之前先写本页暂停并冷却出口，尚在队列、未领取预算票的同页分配会看到暂停而停止；已进入预算领取的分配先完成。拒绝路径每出口每轮至多询问一次，整轮拒绝后退避 60/120/240/480/600 秒再重排；传输/5xx 的通用重试仍受 provider retries 上界。每页最多8个有请求轮次或30分钟硬截止，先到先算；截止在每次 claim、allocation lock 等待和 transport 前检查，截止后不再领取新票或发送新包，已发出的在途请求正常完成并保留计费。到顶按 `retry_budget_exhausted` 结束并列出跳过出口，不能把它写成“全部出口拒绝”。终态同时写 `tyc_investment_page_terminal` 结构化证据（reason、complete、拒绝证据、skipped、in_flight；skipped.reason 含 not_asked / paid_but_not_sent / sent_without_denial / in_flight_before_deadline / egress_cooldown / investment_cooldown / budget_deferred）；暂停和证据不写数据库、不影响搜索/ICP或其它 provider 实例。

ICP 失败后的备用入口探测/预热由现有激活任务统一管理；失败页先释放本地入口并允许重试已就绪入口，不再同步等待备用认证完成。共享页面租约、物理预算、认证及退避规则保持，任务结束或取消时回收备用激活。
