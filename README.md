# 信息收集工作台

通过企业数据源发现根企业与符合持股条件的投资主体，逐一核验工信部网站备案，再对授权主域名执行子域名发现。查询过程、完整性、来源、耗时和结果均保存为可追踪的任务记录。

> 当前版本：2026-10-16。业务查询统一使用自建 HTTP / SOCKS5 代理池。

## 功能

| 页面 | 能力 |
| --- | --- |
| ICP备案查询 | 天眼查（唯一企业数据源），1～5 层投资穿透、最低持股比例，根企业优先，边发现边查询 |
| 主体查询状态 | 完整分页列出未查到的主体，区分待查询、待补查、明确无备案和历史状态待核验；逐条、跨页勾选或一键补查 |
| 子域名查询 | 手动输入主域名或从 ICP 结果选择，被动来源、DNS 字典、智能变体、泛解析识别和可选 HTTP 探测 |
| 历史查询 | 服务端分页与筛选，当前页打开详情，停止任务保留已有结果，支持 Excel 导出 |
| 代理池 | 节点与近期更新结果；服务端只读授权清单新增 / 复查（仅本地管理通道）；来源、Hunter 规则与调度收进设置；保留手动入口管理 |
| 基础配置 | 可选 FOFA / Hunter 配置与系统设置 |

前端采用 React 19、TypeScript、Ant Design 6 和 Vite；后端采用 FastAPI、asyncio worker、PostgreSQL 16 和 YMICP。生产环境由 API 提供前端静态文件。YMICP 默认作为宿主机 systemd 进程运行，也可用 Compose 的 `container-icp` profile 回到容器方案。

## 快速启动

需要 Git、Docker 和 Docker Compose。首次构建会下载镜像及依赖。

```bash
git clone https://github.com/yimingy72/information-collection-workbench.git
cd information-collection-workbench
cp .env.example .env
# 容器版 YMICP（开箱即用）；裸进程安装见下文与 docs/OPERATIONS.md
docker compose -p asset-workbench \
  -f docker-compose.yml -f docker-compose.container-icp.yml \
  --profile container-icp up -d --build
```

若已按 [裸进程部署 YMICP](docs/OPERATIONS.md#裸进程部署-ymicp) 安装宿主服务，直接运行 `docker compose -p asset-workbench up -d --build` 即可，YMICP 不会作为容器启动。

- 工作台：[http://127.0.0.1:8000](http://127.0.0.1:8000)
- 健康检查：[http://127.0.0.1:8000/api/health](http://127.0.0.1:8000/api/health)（`status` 与只读 `credentials_key_ok`；后者为 false 不影响企业 / ICP / 代理池主流程）

首次使用：

1. 在“基础配置 → 代理池配置”添加或导入至少一个国内出口代理，检测通过后才会用于查询；也可在同一页配置 Hunter Key 和语法，由自动任务补充代理。
2. 输入已获授权的企业全称，选择投资深度与最低持股比例，开始查询；子域名查询中 FOFA / Hunter 未配置 Key 时会跳过。
3. 在结果中切换投资、备案和主体列表；对未完成或无备案的主体按需补查。

`.env.example` 中的密码和内部令牌仅供本机使用。服务器首次部署应设置随机的 `POSTGRES_PASSWORD` 和 `ICP_PROXY_CONTROL_TOKEN`，并限制 `.env` 文件权限。平台目前没有账号体系，默认端口仅绑定回环地址，适合本机或 SSH 隧道私有访问。

## 自建代理池

支持以下地址格式，特殊字符使用 URL 百分号编码：

```text
http://proxy.example:8080
http://user:password@proxy.example:8080
https://proxy.example:8443
socks5://user:password@proxy.example:1080
socks5h://proxy.example:1080
http://[2001:db8::1]:8080
```

省略协议时默认 HTTP，`socks://` 是 SOCKS5 别名。批量导入可粘贴每行一个地址，或选择 TXT / JSON 文件；JSON 支持地址数组、含 `proxies` 数组的对象及常见代理地址字段。每批最多 1000 个，重复入口跳过且不覆盖密码或状态，无效行单独报告。代理密码不回传前端。

检测只通过代理访问 `https://beian.miit.gov.cn/`，不认证、不查企业、不探测出口 IP。官网正常的 HTTP 521 JavaScript Cookie 验证页视为连通；**官网连通不等于备案业务查询已经解限**。

所有业务 HTTP 请求，包括企业数据源、ICP、子域名被动来源、已配置的 FOFA / Hunter 和站点 HTTP 探测，均使用已启用且未被隔离的入口。没有可用入口时阻止新查询，运行中故障也不会静默转为直连。Hunter 是唯一例外：仅当显式设置 `HUNTER_EGRESS_MODE=direct` 且部署方确认本机公网出口在国内时才直连，不要求也不读取国内手动代理；默认 `proxy` 或未设置时仍严格走代理。DNS 验证使用系统解析器。

代理有两套互不覆盖的状态：`enabled` 只表达用户意图，只有手动启停和删除会改变它；`status` 只表达健康，只有检测会改变它。单次超时 / 连接重置把 `status` 置为 `error`，入口仍参与选路但排到队尾；连续失败达到 `PROXY_DISABLE_AFTER_FAILURES`（默认 5）才置为 `dead`，此时不参与选路，但 `enabled` 不变；任意一次检测成功恢复 `ok` 并清零失败计数。共享 429 / 入口冷却只记录冷却与提示，不把入口判为 `error`，也不改 `enabled`。全部入口被手动停用或全部 `dead` 时，查询错误会给出对应原因和恢复时间；全部冷却时界面提示“N 秒后恢复”，查询在调度器里等待冷却而不会把整池判空。

不同入口的独立出口由使用者确认，系统不自动识别共出口别名；同出口只启用一个入口。在 Docker Desktop 中访问宿主机代理可使用 `host.docker.internal`；容器内的 `127.0.0.1` 指向容器自身。

### ICP 请求节奏

| 项目 | 当前行为 |
| --- | --- |
| 共享预算 | PostgreSQL 按节点 UUID 跨任务 / 进程共享；每入口一页在途、5 次 / 8 秒、完成间隔至少 0.4 秒；全局默认随健康池扩容，最高 256，可配置更小上限 |
| 滚动窗口 | 每入口滚动 5 页 / 8 秒；认证、JS 验证、验证码、业务与检测的每次上游 HTTP 另受 5 次 / 8 秒限制 |
| 最小间隔 | 操作完成后至少 0.4 秒；没有统一增加 3 秒等待。窗口已自然经过时不再额外停满 8 秒 |
| 会话复用 | 同一代理在有效期内跨任务复用连接和认证；验证码认证最多复用 5 次，并预留 5 秒发送余量；临过期（约 8 秒内）或第 4 次使用后主动续期，避免下一页冷启动 |
| 入口预热 | 有实时 ICP 查询时，worker 对可用入口调用 YMICP `POST /internal/warmup`（JSL + 验证码写入会话池）；仍走 SharedIcpLimiter / HTTP 预算，失败不阻断查询 |
| 预热流水线 | 预热与查询同时开始：哪个入口先热就先投递企业，剩余入口在后台继续预热；不再等全部入口热完。`ICP_WARMUP_CONCURRENCY` 默认 4 |
| 入口存活探测 | 车道分配前对每个出口做一次 TCP + 工信部首页探测；探测并发 `ICP_PROBE_CONCURRENCY` 默认 20（1～64），不占用预热槽位。73 个出口原 4 并发实测约 100 秒，默认 20 并发预期约 20 秒，不再让首条 ICP 查询等 100 秒 |
| 运行中容量刷新 | 每 `ICP_RUNTIME_ROUTE_REFRESH_SECONDS`（默认 30 秒）或容量不足时，用轻量 `get_proxy_runtime_config` 重读入口资格；新增符合 ICP 资格的手动 / 持久入口在原有 probe / warmup 通过后加入剩余主体。删除、禁用或撤销只停止该入口的新派发，在途页面按原规则收尾；旧入口的预算标识、已用计数、间隔、租约、健康和冷却不清零。健康按出口 URL 保留：scope 变化或删除后再加入不会把旧 `dead` 直接复活；重加不等于恢复，仍走既有恢复探测。scope 延迟切换以最新快照为准：页面在途期间 old→new→old 回切会撤回 stale pending，release 不会套用已过期的 new。 |
| 入口激活重试 | 未验证入口首次 probe 因共享预算 / 瞬态连接失败时，按 15 / 30 秒有界退避（尊重适配器 Retry-After / 共享冷却），单任务最多尝试 3 次；明确 401 / 403 / 407、无效配置和 SOCKS4 不重试，且该停止状态跨普通刷新 / 删除再加入保留。入口识别以 route + budget scope + 生命周期代次校验；probe / warmup 只对捕获时的身份写入 ready，scope 变化、撤销或重加后的旧异步结果失效，新身份重新 probe。warmup 明确启用时，新增 / 重加 / scope 变化入口只在 on_lane_ready 或 warmup 完成后才可选；已验证入口一次 probe 失败仍按原行为继续使用。 |
| 失败补查 | 主队列和轮内重试结束后，仍失败的主体再跑一整轮（`ICP_COMPANY_RETRY_ROUNDS`，默认 1，0 关闭），优先落在未失败入口的新代次会话上；两轮都失败才计入 partial 并写「二轮重试仍失败」 |
| 主体最终状态 | 每个主体落库 pending / complete（有记录）/ zero（明确无备案）/ failed（含原因）；可按 run_id 统计总数与各状态计数，补查成功后旧状态被覆盖 |
| 冷热观测 | `icp_page_result` / `icp_page_fetch` / `icp_warmup_*` 记录 `page_kind`（cold/warm）、认证年龄、剩余有效期、uses、续期标记与分段耗时；响应可带脱敏 `diagnostics` |
| 自适应车道 | 仅以明确 TTL 过期比例缩容；initial、uses 与未知慢页不计压力。>30% ×0.8，<10% 且持续饱和、有积压时 ×1.25，至少间隔 30 秒；原始冷页比例另记日志 |
| WAF 拦截 | 按入口增加等待，8 / 16 / 24 秒起，当前最多 80 秒，并应用自适应平滑；真实业务成功后重置 |
| 实际业务 429 | 首次冷却；同入口本轮第二次真实 429 后隔离。全局冷却严格等待，无明确等待时 8 / 16 / 24 秒递增，较长 Retry-After 优先；共享通知不计入口次数 |
| 任务恢复 | 共享冷却结束后默认最多恢复 6 次；保持待查队列，每主体因冷却重入队默认最多 3 次；未完成项保留定向补查 |

冷却结束不代表入口自动恢复，需检测并按实际业务结果核验；官网检测成功不清零业务受限次数。重启、刷新认证和删除代理不会清空请求历史。仅收到共享冷却通知的其他入口不会被误隔离，也不会通过切换代理硬绕过 429。

普通业务 HTTP 复用每入口连接池；连接失败的入口短暂冷却 15 秒，只在已配置池内恢复。天眼查按出口各持一个客户端，投资预算票及既有冷却都以真实出包出口为键，已冷却出口会被后续请求跳过；不会出现“记在 A 出口、从 B 出口发包”的情况。搜索遇到裸 302004、明确 mustlogin / 登录原文、401 或 403 仍停止本次调用，不据业务码断言登录或配额。投资页把 302004、明确登录、401 和 403 当作“本页在该出口被拒”：同一轮换下一个 verified 出口，全轮拒绝后按 60 秒起、翻倍到 600 秒退避重排。页面最多重试 8 个有请求的轮次或 30 分钟硬截止（先到先算；覆盖预算领取、allocation lock 等待和真实发送）；只有每个当前 tyc_ok 出口在本页最近 10 分钟内都有两次明确拒绝才判“拒绝已证明”，否则上限到期按“重试预算耗尽、证据不完整”结束，并逐项列出未询问 / 被跳过出口的原因。逐次 HTTP 状态、errorCode、出口匿名 scope 和文案哈希都会落日志。增加本地槽位或 worker 数量不会增加同一入口的 ICP 数据库额度。API、worker 和 YMICP 必须使用同一数据库及相同的内部控制令牌。

### 服务端授权清单更新：受保护的本地管理通道

`#proxies` 默认显示节点和最近 10 次结果，兼容 `#proxy-settings`。来源 / Hunter 规则 / 调度收入设置；打开页面、刷新列表和状态不请求 Hunter。既有来源与预算、采集逻辑不变。

本地夹具截图：[管理页面](docs/screenshots/proxy-inventory-admin.png) · [普通 HTTP 禁用态](docs/screenshots/proxy-inventory-public-disabled.png)。

新同步入口默认关闭。授权来源只允许运维预先配置、只读挂载的 JSON 文件（`PROXY_INVENTORY_FILE`），进程校验绝对路径、普通文件、root / 管理进程所有权、只读挂载、大小与逐项格式，不接受客户端自填地址、reference、清单路径或探测目标。清单格式如下，示例地址必须由运维替换为明确获授权资产，文件不提交仓库：

```json
{"nodes":[{"proxy_url":"http://proxy.example:8080","sources":["team-inventory"],"authorization":{"basis":"owned","reference":"CMDB record / change ticket"}}]}
```

日常无需重复填写清单。按钮和 CLI 都只提交 `{"mode":"add"}` 或 `{"mode":"recheck"}`；add 仅新增服务端清单内缺失持久池节点，recheck 仅复查清单内已有节点。来源标签不授予权限，重复项去重并保留标签；不删除清单外节点、不清冷却 / 租约 / 预算，空清单连数据库和历史记录都不访问、不写入，且不发探测。

普通 HTTP API（包括 loopback、代理头、Cookie 或自称管理员的 Authorization）不允许触发此写操作。管理服务仅用 `python -m app.proxy_inventory_admin` 启动：socket 所在目录必须是进程所有的 0700 目录，socket 创建即为 0600，没有 TCP 端口、Bearer 密钥或浏览器长期密钥；另校验 loopback Host、同源 Origin 与 Fetch-Site，防 CSRF 和 DNS rebinding。认证先于读清单、取库或检测。未配置 / 文件可写 / 非只读挂载时保持关闭。

运维一次性部署见 `docs/OPERATIONS.md` 和可选 `docker-compose.proxy-inventory-admin.yml`。配置完成后，管理员在 socket 所在主机的仓库目录直接执行：

```bash
python3 scripts/sync_proxy_inventory.py --mode add
```

容器部署的一条命令为：

```bash
docker compose -p asset-workbench -f docker-compose.yml -f docker-compose.proxy-inventory-admin.yml exec -T proxy-inventory-admin python -m app.proxy_inventory_cli --mode add
```

复查将 `--mode add` 改为 `--mode recheck`；自定义本地 socket 可用 `--socket`，不再支持 `--manifest` 或 `--api-base`。浏览器由已认证 SSH 管理员通过 `ssh -N -L 127.0.0.1:18873:/run/asset-workbench/proxy-inventory-admin.sock admin@server` 转发后，访问 `http://127.0.0.1:18873/#proxies`；SSH 账号须拥有 socket 访问权限。普通 HTTP 页面展示关闭状态，管理页面显示运维清单数量，按钮只需确认触发，没有节点输入表单。远程传输经 SSH 加密，不开放公网明文管理接口。

完整成功退出 0，部分完成或清单 / 通道失败退出 1，命令参数错误退出 2。超时时先刷新列表再重试，已保存结果保留。该功能不搜索免费节点、不调用 Hunter、不新增或扩大公网探测目的地；只沿用既有方法验证清单内显式授权资产。

### Hunter 既有自动代理池

“基础配置 → 代理池配置”维护手动国内引导入口与自动测活持久池。迁移 051 清理旧 dead 展示行和失效渠道，保留冷却墓碑、历史证据及全部业务预算；只有通过两级测活或独立 ICP 分支的公开 / Hunter 候选才写入 `proxy_pool_nodes`，自动 `approved=true`。已有节点单次超时不会被删除，也不会写入 24 小时墓碑：先递增失败计数并在 15 分钟后复测，连续 3 次连接级硬失败才标 `dead` 并进入最长 6 小时的墓碑。新候选失败只记短冷却墓碑。批量导入可选“仅保留测通节点”，列表优先显示低延迟健康入口，并支持一键清理失败节点。

- Hunter API Key 与子域名数据源共用 Fernet 加密行；响应只返回是否配置。请求固定走国内业务代理，无可用代理时拒绝发送。
- 默认语法每次 1 页 × 10 条，按端点去重，先测活再入池并自动准入；配置更多分页会消耗更多积分。
- 不发 `start_time` / `end_time`，但这不保证免费计费。`40204` 是本次 API 搜索权益积分不足，不是每日免费余额为零，也没有免费回退。
- Hunter 输入在请求与积分预留前校验：空语法或超过 5 个未加引号的 `||` 本地拒绝；上游错误保留脱敏 `message`。`reserved` 是累计本地预留，`spent` 是包含在途和未知收费的保守预算占用，迁移 053 的 `confirmed_spent` 只累计有明确消费字段的上游消耗。已知零扣费的 40201 释放本次预留；没有消费证据时不记为已确认收费，也不擅自退款。HTTP 429 按至少 60 秒与更长 Retry-After 共享延后，不在当前请求重试。
- Hunter 预留返回实际预算 UTC 日，两个消费入口结算必须携带该日期；跨午夜仍结算原日，原账本缺失或在途不足会明确报错。余额检查点包含日期，跨日快照直接丢弃，不改写新日预算。子域名与代理池入口的 HTTP / 业务 429 均写同 Key 的共享冷却，停止当前调用。
- 迁移 054 保存低余额快照未覆盖的预留差额 `balance_debt`；退款先抵消差额，再在最新有效余额和日限内释放额度，不能把 0 / 3 的余额退成 10。新的有效充值快照可以重新校准，仍保留其他在途和未知账单的保守占用。
- 天眼查企业搜索恢复原 `POST searchCompanyV4`，与连接能力检测共用 `Version: TYC-Web`、请求构造及业务响应解析，保留原 headers / body 和投资接口。检测仅用固定无实体匹配关键词、1 条分页和 5 秒超时，单请求无重试、跳转或切换入口。必须返回合法 `data.companyList`，HTTP 200 或 `data.token` 不能代表通过。405、网络 / schema 异常和裸302004为能力未知，不计连接失败；明确登录、访问拒绝、地域拒绝和429停止本次调用。
- 后台每轮只复检一个既有入口，失败即结束本次检查；每次尝试更新 `tyc_checked_at`，未知 / 未通过仍保持 `tyc_ok=false`，不能凭时间或旧错误授予能力。默认 6 小时（`MANUAL_TYC_RECHECK_SECONDS`）加每个入口最多 30 分钟确定性抖动后才允许正常复检，429 还须等待更长 Retry-After，显式重新检测也遵守该冷却；旧 GET405 / V3 错误可经真实成功响应恢复，持久错误文字不再无限期锁住整池。默认 Hunter 搜索不变，不新增其它端点或出口批测。
- 通用测活通过严格 CA / 主机名校验及双目标 HTTPS 内容验证；累计延迟超过 `PROXY_MAX_LATENCY_MS=8000` 的慢候选不准入。并发从 `proxy_pool_settings.probe_concurrency` 读取（S1 最高 40、S2 最高 16），S1 默认 4 秒并只对瞬时连接错误重试 1 次，S2 默认 6 秒；不再使用 250 / 30 的写死突发。海外 `global_ok` 不再是国内业务能力的前置条件：HTTP / HTTPS CONNECT / SOCKS5 若海外目标失败，会独立尝试 `beian.miit.gov.cn:443`，通过后再做带共享租约的 ICP 官网检测与天眼查地域验真，分别授予 `icp_ok` / `tyc_ok`；单个天眼查失败只清 `tyc_ok` 并让本批后续 TYC 检查跳过，不中断整轮采集。SOCKS4 只用于通用 / 子域名。
- 健康节点按 `probe_interval_seconds` 复检；通用探测优先，legacy ICP 复检只处理 `next_probe_at IS NULL` 的旧行，避免同一节点被两条路径并发探测。失败墓碑跨源保留，按 15 分钟 / 1 小时 / 6 小时封顶递增，探测成功一次即清零失败计数并删除墓碑；`cleanup_days` 控制 dead 行保留天数。

迁移 `049_proxy_sources_and_two_stage_probe.sql` 停用下面的重叠默认语法，改用 SOCKS5 / HTTP CONNECT 常用口与三运营商长尾互斥分片，覆盖 HTTP/1.0 与 HTTP/1.1 CONNECT 变体；自定义语法保留。新语法尚未使用真实 Key 实测，不承诺命中量。下表仅为旧语法在 `2026-12-02` 的历史 total：

| 语法 | 用途 | 验证 total |
| --- | --- | ---: |
| `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"` | SOCKS5 电信 | 509 |
| `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国联通"` | SOCKS5 联通 | 172 |
| `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国移动"` | SOCKS5 移动 | 122 |
| `protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.port_count<"2"&&ip.port>="5000"` | SOCKS5 高频端口 | 226 |
| `protocol=="http"&&protocol.banner="HTTP/1.1 200 Connection established"&&ip.country="CN"` | HTTP 开放代理 | 96 |
| `protocol=="http"&&protocol.banner="HTTP/1.1 200 Connection established"&&ip.country="CN"&&ip.isp="中国电信"` | HTTP 开放代理 电信 | 81 |
| `protocol=="http"&&protocol.banner="HTTP/1.1 200 Connection established"&&ip.country="CN"&&ip.isp="中国联通"` | HTTP 开放代理 联通 | 3 |

HTTP 语法必须用 `HTTP/1.1 200 Connection established`（CONNECT 隧道响应）识别开放代理；只用 `protocol=="http"` 会匹配数千万台普通网站，不是代理。单条语法 `total` 超过 5000 会直接拒绝拉取并报“语法过宽，疑似未过滤代理特征”，防止把库打爆。

Hunter 发送槽按 Key 摘要写入 PostgreSQL，代理与子域名采集共用至少 8 秒间隔及原子积分预留。Hunter 出口默认 `proxy`，必须使用检测成功且标注 cn 的手动代理；本机公网出口已在国内时建议显式设置 `HUNTER_EGRESS_MODE=direct`，直连不读取代理池，403 按出口 / 配置排查而不是 API Key。最新免费 / 权益余额可校准错误的本地零值，同时扣除余额观测期间的在途 / 新预留，且受 `HUNTER_DAILY_MAX_POINTS`（默认 500）扣除当日累计预留后的上限约束；余额刷新和重启不清累计账本，未知余额与预算不足均停止。40204 不再写入假余额 0。先前已返回的候选仍测活保存。

### 精选来源管理 API

公开渠道只保留在 182 验证有产出的 MaximilianFeix 聚合清单，界面统一为“全网高产免费代理聚合”，以及配置 Key 后才可使用的 Hunter。移除 ProxyScrape 超时渠道和低效备用渠道；旧运行记录仍保留。清单抓取使用已检测代理、10 秒 / 4 MiB 上限与条件缓存；来源 403 / 429 不通过换入口硬绕过。免费源使用镜像回退（jsDelivr → ghproxy → raw.githubusercontent），raw.githubusercontent 在部分国内网络不可达。每轮 `proxy_source_runs.stats` 只由本轮 `per_source` 与端点并集重建：失败→成功会清除上一轮 `status=failed` / `error` / `retry_seconds` / `failure_streak`，HTTP 200→304 会更新 `not_modified` 与当前 `http_status`，不沿用上一轮延迟；多源混合运行不为整体伪造单一 HTTP 状态或延迟。

| 方法与路由 | 用途 |
| --- | --- |
| `GET /api/v1/proxy-pool/inventory` | 安全管理通道状态；普通 HTTP 只返回关闭状态，不回清单或凭证 |
| `POST /api/v1/proxy-pool/sync` | 仅受保护本地 Unix 管理通道，body 只含 mode=add / recheck；服务端只读清单限定范围，403 未授权、422 非法触发字段、503 配置不可用 |
| `GET /api/v1/proxy-sources` | 来源配置状态、最近产出与下次刷新 |
| `PATCH /api/v1/proxy-sources/{id}` | `enabled` / `refresh_seconds`（300–604800） |
| `POST /api/v1/proxy-sources/{id}/refresh`、`POST /api/v1/proxy-sources/refresh-all` | 202 返回持久任务；worker 领取执行 |
| `POST /api/v1/proxy-sources/refresh-configured` | 受保护 Unix 管理通道，无 body / query 参数；只刷新服务端已启用来源 |
| `GET /api/v1/proxy-source-runs?limit=20`、`GET /api/v1/proxy-source-runs/{id}` | 阶段计数与各来源状态；也含 `phase=inventory_add / inventory_recheck` 的清单操作脱敏摘要 |
| `GET /api/v1/proxy-pool` | 保留 limit / offset / status / source，增加 protocol / region / capability / keyword 与同口径 filtered_counts；来源为多对多 `sources[]` |
| `PATCH /api/v1/proxy-pool/{id}` | 手动变更准入；拒绝会持久化为 `approval=deny`，后续探测不会静默改回允许。测通节点默认自动 approved，但不会凭此授予 ICP / 天眼查能力 |

`httpx-socks>=0.10.0,<1` 提供 SOCKS4 通用传输；`require_proxy_urls(config, capability="global_ok")` 供通用消费者选路。默认业务路径排除 SOCKS4 与未获 ICP 能力的公开节点。隔离数据库测试可用 `PROXY_SOURCES_TEST_DATABASE_URL`（仅测试）。

配置来源补池命令：`docker compose -p asset-workbench exec -T api python -m app.proxy_sources_cli`。需已运行受保护的管理 UDS 和 worker；命令等待并输出持久任务摘要，包括新增、复用、冷却跳过、拒绝、清理数、每协议阶段数及 Hunter 预留 / 已确认消费 / 未知收费次数。免费源先执行，Hunter 只执行已启用且到期查询。`HUNTER_SOURCE_DAILY_MAX_POINTS` 默认 **0**（关闭自动收费），显式设置 1–500 后仍受来源与查询开关、共享余额和 `HUNTER_DAILY_MAX_POINTS` 约束；自动上限使用同 Key 当天全部保守占用，不是另一份可重复花费额度。

迁移 055 仅将语法与标签均匹配系统旧 HTTP 常用口默认的记录替换为三个端口互斥分片，继承原开关和分页；已有分片不改，自定义语句不改。各分片不超过已知 5 个 OR 限制；尚未实测的上游有效性不能保证。刷新间隔可设 300–604800 秒，修改即重算下次到期但保留关闭状态与失败冷却。304 / 相同哈希复用有界候选正文，按数据库健康 / 墓碑决定是否实测，不再丢失待恢复候选。

## 主体列表与备案补查

“未查到的主体”使用服务端分页展示完整公司名单，区分：

- **待查询 / 待补查**：尚未执行、受限、超时或分页不完整。
- **查询完成，无备案**：已按当前公司全称查询，且上游明确返回 `total=0`。
- **历史状态待核验**：旧任务未保存完整性证据，不能猜测为查询成功或无备案。

可逐条、跨页勾选或一键重新查询。补查会另建后台任务，沿用原投资关系及未选主体的结果；只实时查询选中主体的 ICP，跳过投资发现和缓存读取。原任务、结果和耗时保留，补查仍遵守共享预算与完整性校验。公司查询未完成通过列表展示，不再铺成整页错误警告。

## 完整性与性能

新增只读接口：`GET /api/v1/overview`、`GET /api/v1/collection-runs/{id}/progress`、`GET /api/v1/subdomain-runs/{id}/progress`、`GET /api/v1/proxy-pool/settings`。总览不请求上游、不返回密钥；基础配置增加 manual + active 持久池的 `proxy_summary`。阶段总量未确认时返回 `total=null / total_known=false`。

进度 v1 保留既有字段，增量返回 `completeness.details[]`（核验范围、单位、待处理及不完整数量）和阶段 `source_counts`（按根域 × 来源的执行终态）。投资失败页与同一来源/企业的覆盖缺口不重复汇总，独立 total 缺口仍保留；ICP 失败按本任务公司全称去重计数，不能将页数和企业数相加当作失败企业数。子域阶段的 `completed / total` 仍为已处理根域，来源覆盖另行核验，3/3 根域处理完不代表来源全部成功。历史警告没有稳定执行标识，作为可能重叠的证据单列；兼容计数 `pending_items / incomplete_items` 不是去重主体总数，界面使用分单位明细，不相加显示“共 N 项不完整”。

阶段完成需有工作完成、生产者封口或合法空结果的证据；任务终止本身不代表阶段完成。零工作启动失败及取消后的未执行阶段返回 `not_started`，排队中的阶段为 `pending`，中途取消的未完成阶段为 `cancelled`，已完成阶段保留 `complete`；成功历史缺少阶段证据时为 `unknown`。界面直接展示启动失败原因，合法零结果与无待处理项仍显示完成。企业查询的 `fields` 只控制投资采集，`["invest"]` 和 `["partner"]` 都包含 ICP；目前没有关闭 ICP 的字段选项。`partner` 单选及 ICP 补查不执行投资，补查还跳过企业发现，相关阶段显示 `skipped`。

天眼查每次真实 HTTP 尝试领取共享额度，成功也推进公平游标；当前入口无票时先尝试其它已有合法额度的入口，全部无票才等待。预算数据库不可用时暂停，不回退进程额度。分页按完成情况滚动补位，保留层间 BFS 与 total 完整性核验。ICP 按待查需求激活入口，首个探测通过入口即可消费；生产者封口、队列排空后取消冗余预热。已发 YMICP 握手仍由服务端持有租约至完成或清理。

ICP 正常 initial / ttl / uses 认证不再触发健康池收缩；route_change / upstream_reject 或其它有证据的异常冷页仍参与反馈。降并发同时优先复用最近成功的热会话，热集合暂时无合法额度时仍可使用合法备用入口。日志 `cold_ratio` 保留真实观察值，调节决策使用排除正常续期后的压力窗口。

SSE 终态循环排空后才发 `done.final_watermark`；从运行态转终态时重放一次权威快照以覆盖低序号晚提交，客户端应按结果键幂等合并。来源异常的旧字符串警告无法证明覆盖完整，worker 保守标记 partial；结构化信息提示可显式声明 `complete=true`。

离线回放：`python scripts/benchmark_10x_replay.py --repeats 3 --output /tmp/replay.json`。使用真实企业 / ICP 调度与旧 / 新子域引擎、MockTransport、内存仓储及确定性时钟，分别报告核心管线、实际子域来源 / DNS / 动态 HTTP / 刷写全部参与的端到端、纯 ICP 冷缓存；不等同生产或全栈数据库性能验收。

三轨合流的 40 出口场景 S 端到端中位数达到 11.43x、四集合 hash 一致，隔离 PostgreSQL 测试 865 passed / 0 failed / 0 skipped。固定输入、原始 JSON、测试输出及边界见 [集成验收报告](docs/INTEGRATED_10X_BENCHMARK_20261207.md)；[核心回放报告](docs/SPEED_10X_CORE_REPLAY_20261207.md) 保留 PR #22 当时固定 20 槽模型的历史结果。

ICP 单页大小为 26，按“域名 + 服务备案号”去重，无域名记录使用主体字段识别。只有唯一记录数严格等于工信部 `total` 才标记完整。缺少总数、数量不符、超时或限流时保留已获取结果及未完成状态，不按默认 50 页截断。

投资关系按层并发处理，按最浅深度遍历共享企业；已知总数后定向恢复缺页。ICP 与投资发现重叠执行，入口释放会主动唤醒等待任务，不必等待整批最慢企业结束。

ICP 每次企业尝试保留 80 秒**活跃查询**预算（`route_wait`、`cooldown_wait` 与排队等待不再计入该 80 秒；等待路由超时独立为 `ICP_ROUTE_WAIT_TIMEOUT_SECONDS=120` 秒），冷页面 / 热页面超时上限为 45 / 30 秒，更早到期的活跃预算优先生效。默认最多 2 次企业尝试，退避 0.5 秒；主队列结束后对仍可重试的失败主体执行有界自适应尾部收敛（避开此前失败出口、吸纳运行期新路由，并在连续零进展 / 总轮次 / 总时长或全池真实 429 隔离时熔断停止），不再固定二轮后放弃。本地共享冷却、路由冷却、等待路由超时与上游 HTTP 429 严格区分归因。完整快照缓存默认 24 小时，明确零结果缓存 6 小时；只有版本、有效期、去重数量和权威总数均匹配才复用，失败与部分结果不写完整缓存。

每个主体的最终状态都会落库，不再只有成功路径：`pending`（排队 / 查询中）、`complete`（有备案记录）、`zero`（上游明确返回 total=0）、`failed`（补查后仍失败并附原因）。列表接口按 run_id 返回 `pending_state_count` / `complete_state_count` / `zero_state_count` / `failed_state_count` / `unknown_state_count`，五者之和等于 `all_count`；补查成功后失败计数随之下降。

子域名候选必须经过 DNS 验证才入库，不按 10,000 个截断。FOFA / Hunter 仅配置后启用，只贡献候选名。最多 200 个主域名，进程共享根域名 / DNS 并发为 5 / 128；HTTP 工人数按健康通用隧道数 ×4 动态计算，进程上限 160，每入口跨客户端最多 8 个连接（含正文读取），同一目标 host 串行且完成后至少间隔 0.4 秒，429 保持该 host 冷却、不换入口或协议重试。HTTP 仅探测 80 / 443，逐跳验证公共 IP。打开任务先加载一页，运行中靠 SSE 增量，完成后按页搜索、筛选，导出时再取全量。

单个主域名的 DNS 预检持续失败时，仅暂停该主域名并记录“结果不完整”，其他主域名继续查询；取消或尚未执行完成的主域名不会计入已处理进度。DNS 预检失败不会被当作“没有泛解析”，数据库写入和任务租约故障仍会终止任务。

实际耗时须与查询完成情况一起评估。已有实测包含提前受限的部分完成任务，**尚不能据此宣称完整查询提速**；单入口一次在等待 80 秒后恢复，也不能视为通用解限阈值。测量条件和逐次数据见 [性能与完整性审计](docs/PERFORMANCE_AUDIT.md)。

## 私有服务器部署

在服务器准备代码并配置 `.env` 后，使用私有部署覆盖文件：

```bash
# 裸进程 YMICP（推荐，先执行 docs/OPERATIONS.md 的安装脚本）
docker compose -p asset-workbench -f docker-compose.yml -f docker-compose.server.yml up -d --build

# 或全容器回滚
docker compose -p asset-workbench \
  -f docker-compose.yml -f docker-compose.server.yml -f docker-compose.container-icp.yml \
  --profile container-icp up -d --build
```

API 仅绑定服务器的 `127.0.0.1:8000`；裸进程 YMICP 监听 `127.0.0.1:16181`，容器回滚时同样只映射回环地址。在本机建立隧道，将 `user@your-server` 替换为实际 SSH 用户与地址：

```bash
ssh -NT -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 \
  -L 127.0.0.1:18000:127.0.0.1:8000 user@your-server
```

随后打开 [http://127.0.0.1:18000](http://127.0.0.1:18000)。备份、数据迁移、离线镜像传输及排障见 [运行与部署说明](docs/OPERATIONS.md#私有服务器部署)。迁移后应停止使用独立数据库的旧实例，避免同一批代理被两份预算同时调度。

## 启动、升级与本地开发

升级前先结束在途任务并备份 PostgreSQL；API / worker 启动时自动应用 SQL 迁移。当前版本包含代理池、共享预算、主体状态、Hunter 代理池和代理健康语义迁移 `033`～`057`，不要跳过或混用旧进程。

标准构建（裸进程 YMICP 已是默认）：

```bash
git pull --ff-only
sudo scripts/install-ymicp.sh
docker compose -p asset-workbench up -d --build
```

全容器方式：

```bash
git pull --ff-only
docker compose -p asset-workbench \
  -f docker-compose.yml -f docker-compose.container-icp.yml \
  --profile container-icp up -d --build
```

`ICP_CONCURRENCY`、`ICP_WARMUP_CONCURRENCY`、`ICP_PROBE_CONCURRENCY`、`ICP_WARMUP_TIMEOUT_SECONDS`、`ICP_PROXY_REQUEST_LIMIT`、`ICP_PROXY_REQUEST_GAP_SECONDS`、`ICP_BATCH_PAUSE_SECONDS` 已改为 API / worker 的环境变量；真正限制单入口节奏的仍是 PostgreSQL 共享预算（动态全局在途上限、每入口 5 页 / 8 秒）。调小间隔或冷却会更快撞 429 / 创宇盾。调整方法、参数影响和回滚步骤见 [运行与排障](docs/OPERATIONS.md#裸进程部署-ymicp)。

宿主机构建前端，再使用 `Dockerfile.local`：

```bash
cd frontend
npm ci
npm run build
cd ..
mkdir -p .frontend-dist-local
cp -R frontend/dist/. .frontend-dist-local/
docker build -f Dockerfile.local -t asset-workbench-api:latest .
# 裸进程 YMICP（默认）
sudo scripts/install-ymicp.sh
docker compose -p asset-workbench -f docker-compose.yml -f docker-compose.local.yml up -d --no-build api worker
# 容器回滚时再构建并启用：
# docker build -f Dockerfile.ymicp -t asset-workbench-ymicp:latest .
# docker compose -p asset-workbench -f docker-compose.yml -f docker-compose.local.yml \
#   -f docker-compose.container-icp.yml --profile container-icp up -d --no-build api worker ymicp
```

后端本地开发要求 Python 3.12+：在 `backend/` 安装 `requirements.txt`，运行 `uvicorn app.main:app --reload` 和 `python -m app.worker`。前端使用 `npm ci && npm run dev`，Vite 将 `/api` 代理到本地 API。

```bash
python3 -m pytest backend/tests -q
cd frontend
npx tsc --noEmit -p tsconfig.json
npm run build
```

测试使用模拟 I/O、本机协议服务和隔离 PostgreSQL，不向第三方刷量。跨进程数据库测试需设置 `WORKBENCH_TEST_DATABASE_URL`，且库名必须以 `_test` 结尾；未设置时跳过该组测试。详细环境和复现方法见 [运行与排障](docs/OPERATIONS.md)。

## 环境变量

| 变量 | 默认值 | 含义 |
| --- | --- | --- |
| `DATABASE_URL` | 本地 PostgreSQL；Compose 指向 `postgres` | 数据库连接 |
| `POSTGRES_PASSWORD` | `workbench`，仅供本机 | Compose 数据库密码；首次服务器部署应生成随机值 |
| `DATABASE_POOL_MIN_SIZE` / `DATABASE_POOL_MAX_SIZE` | 2 / 20 | 每进程数据库连接池 |
| `TIANYANCHA_BASE_URL` | `https://capi.tianyancha.com` | 企业接口 |
| `TIANYANCHA_MAX_PAGES` | 50（1～500） | 单次投资穿透的绝对分页上限；到顶按“结果不完整”报错，不静默截断 |
| `TIANYANCHA_INVEST_MAX_PER_MINUTE` / `TIANYANCHA_INVEST_BUDGET_PER_MINUTE` | 60 / 50 | 投资接口实测每 IP 每分钟 60 次；实际按 50 次规划并主动等待，超预算不再硬打 |
| `TIANYANCHA_INVEST_QUOTA_RETRIES` | 3（1～10） | 仅保留给旧显式配额信号 / 地域封禁分支；投资页的 302004、明确登录、401/403 走页级换出口与跨轮退避，不受该值截断 |
| `MIIT_API_URL` | Compose：`http://host.docker.internal:16181`；裸跑 API：`http://127.0.0.1:16181` | 内部 YMICP 地址；全容器回滚用 `http://ymicp:16181` |
| `ICP_PROXY_CONTROL_TOKEN` | 本机示例值 | API / worker 与 YMICP 的内部令牌，三者须一致 |
| `ICP_PROXY_CONCURRENCY_PER_NODE` | 1（1～8） | 每个代理的本地会话车道数。YMICP 同出口只发一个页面租约，调大不增加上游并发；预算仍按出口 URL 计价，不会变成 10 页 / 8 秒 |
| `ICP_PROXY_REQUEST_LIMIT` | 5（1～50） | 每入口本地连续请求上限；调大主要增加排队，数据库仍按 5 页 / 8 秒放行 |
| `ICP_PROXY_REQUEST_GAP_SECONDS` | 1.0（0.05～10） | API / worker 同入口最小请求间隔；compose 与 .env.example 默认一致，数据库仍强制完成后至少 0.4 秒 |
| `ICP_BATCH_PAUSE_SECONDS` | 8（0.5～120） | 打满后本地冷却，也作为 WAF / 无明确 Retry-After 429 的默认冷却；调小恢复更快但更易触发 429 / WAF，调大更保守 |
| `ICP_EGRESS_FAILURE_THRESHOLD` / `ICP_EGRESS_PROBE_FIRST_SECONDS` / `ICP_EGRESS_RECOVERY_SECONDS` / `ICP_EGRESS_SUCCESS_THRESHOLD` / `ICP_EGRESS_FAILURE_DECAY_SECONDS` | 3 / 60 / 600 / 2 / 300 | 出口健康：**只有连接级失败**（TCP 连不上、`ConnectError` / `ConnectTimeout` / `ProxyError`）累加连续失败，3 次标 `dead` 不再选路；429（任意文案）、403 / 5xx、创宇盾、页面超时只降级为 `suspect` 并换出口。连续失败超过 300 秒（30～3600）衰减为 0，不跨轮次累积。选路需要容量时首次恢复探测在 60 秒后，失败按 60 / 120 / 240 … 指数退避到 600 秒，探测成功立即复活并清零计数；失败过的出口连续成功 2 次回到 `healthy` |
| `ICP_PROBE_ENABLED` / `ICP_PROBE_CONNECT_TIMEOUT_SECONDS` / `ICP_PROBE_HTTP_TIMEOUT_SECONDS` / `ICP_PROBE_CONCURRENCY` | true / 3 / 8 / 20 | 带共享租约的 TCP + ICP 官网探测，接受 200 / 521；不访问 IP 回显；只有连接级失败计入 dead 阈值 |
| `PROXY_DISABLE_AFTER_FAILURES` | 5（1～20） | 手动代理连续检测失败多少次后置为 `dead` 并退出选路；此前只置 `error` 且仍参与选路。任何探测都不会修改 `enabled` |
| `PROXY_ALLOW_PRIVATE_ENDPOINTS` | false | 手动代理默认拒绝环回、链路本地、云元数据与内网地址，防止配置入口变成 SSRF；确需连接内网代理时才设为 true，并保持 API 不暴露公网 |
| `PROXY_PROBE_S1_TIMEOUT_SECONDS` / `PROXY_PROBE_S2_TIMEOUT_SECONDS` / `PROXY_PROBE_S1_RETRIES` | 4 / 6 / 1 | 两级通用测活单阶段超时；S1 只对连接级瞬时错误重试，协议拒绝不重试 |
| `PROXY_PROBE_STAGE1_MAX_CONCURRENCY` / `PROXY_PROBE_STAGE2_MAX_CONCURRENCY` / `PROXY_PROBE_TYC_CONCURRENCY` | 40 / 16 / 3 | 写死并发上限；实际 S1 / S2 还受 `proxy_pool_settings.probe_concurrency` 收敛，TYC 能力检测单独限流 |
| `PROXY_PROBE_DOMESTIC_FALLBACK` / `PROXY_PROBE_DOMESTIC_TARGET_HOST` / `PROXY_PROBE_DOMESTIC_TARGET_PORT` | true / `beian.miit.gov.cn` / 443 | 海外目标失败后的独立国内连通分支；通过后才进入 ICP / TYC 检测，不代表已通过备案业务 |
| `MANUAL_TYC_RECHECK_SECONDS` / `MANUAL_TYC_RECHECK_JITTER_SECONDS` | 21600 / 1800 | 手动入口后台 TYC 复检基线 6 小时，加每入口最多 30 分钟确定性抖动；429 仍按 Retry-After |
| `ICP_CONCURRENCY` / `ICP_GLOBAL_MAX_INFLIGHT` / `ICP_WARMUP_CONCURRENCY` / `ICP_WARMUP_TIMEOUT_SECONDS` | 256 / 0 / 8 / 45 | 本地安全上限 / 跨进程容量（0 按健康池自动）/ 预热并发 / 超时；每入口预算不变 |
| `ICP_RUNTIME_ROUTE_REFRESH_SECONDS` | 30（1～300） | 运行中重读轻量代理资格的快照间隔；只在有积压时触发，新增/撤销入口仍走既有 probe / warmup 和共享预算 |
| `ICP_LANE_ADAPTIVE` / `ICP_LANE_COLD_RATIO_HIGH` / `ICP_LANE_COLD_RATIO_LOW` / `ICP_LANE_ADJUST_INTERVAL_SECONDS` / `ICP_LANE_WINDOW` | true / 0.30 / 0.10 / 30 / 50 | 按可避免 TTL 过期比例伸缩，排除 initial / uses / 未知慢页 |
| `ICP_PAGE_TIMEOUT_SECONDS` / `YMICP_QUERY_HARD_TIMEOUT_SECONDS` / `YMICP_WARMUP_HARD_TIMEOUT_SECONDS` | 45 / 43 / 40 | YMICP 硬超时必须低于后端页面超时；旧较大覆盖值自动钳制到后端上限减 2 秒 |
| `ICP_RATE_LIMIT_MAX_PAUSES` / `PROXY_MAX_LATENCY_MS` / `HUNTER_DAILY_MAX_POINTS` | 6 / 8000 / 500 | 共享冷却恢复次数（仅统计真实上游 429） / 主池候选延迟准入 / Hunter 每日累计预留上限 |
| `HUNTER_EGRESS_MODE` | proxy | Hunter 出口：默认 `proxy` 必须使用检测成功且标注 cn 的手动代理；仅显式 `direct` 时本机直连，不读取代理池，要求本机公网出口在国内（国内机器建议 direct）。余额接口的 `egress` 会如实返回当前模式 |
| `ICP_COMPANY_MAX_ATTEMPTS` / `ICP_COMPANY_RETRY_BACKOFF_SECONDS` | 2 / 0.5 | 企业尝试次数 / 重试退避秒数 |
| `ICP_COMPANY_RETRY_ROUNDS` | 1 | 主队列结束后是否开启有界自适应尾部收敛（0 关闭，>=1 开启） |
| `ICP_CONVERGENCE_MAX_ROUNDS` / `ICP_CONVERGENCE_ZERO_PROGRESS_ROUNDS` / `ICP_CONVERGENCE_MAX_SECONDS` / `ICP_ROUTE_WAIT_TIMEOUT_SECONDS` | 15 / 3 / 1800 / 120 | 自适应收敛最大轮次 / 连续零进展熔断轮数 / 收敛总墙钟上限 / 等待路由独立超时 |
| `ICP_COOLDOWN_MAX_REQUEUES` | 3（0～10） | 本轮内被全局冷却挡住的企业最多重新入队几次；超限才以“全局冷却重试 N 次后仍失败”记失败 |
| `ICP_CACHE_ENABLED` | true | 复用经完整性验证的缓存 |
| `ICP_CACHE_TTL_HOURS` / `ICP_ZERO_CACHE_TTL_HOURS` | 24 / 6 | 非零 / 零结果缓存小时数 |
| `WORKER_POLL_SECONDS` / `WORKER_LEASE_SECONDS` | 1 / 120 | 任务轮询秒数 / 租约秒数 |
| `WORKER_CONCURRENCY` / `SUBDOMAIN_WORKER_CONCURRENCY` | 2 / 2 | 工作协程数量 |
| `WORKER_SHUTDOWN_TIMEOUT_SECONDS` / `WORKER_LOOP_MAX_FAILURES` / `WORKER_LOOP_RESTART_SECONDS` | 30 / 10 / 2 | SIGTERM 后等在途任务的上限秒数 / 单个后台循环连续异常多少次才退出进程 / 循环重启退避基数 |
| `PROVIDER_REQUEST_CONCURRENCY` / `PROVIDER_PAGE_CONCURRENCY` | 80 / 12 | 共享物理请求 / 单企业分页安全上限；遍历与分页实际并发按健康出口数缩放，单出口投资 50/min 不变 |

## 文档与使用范围

- [产品说明](PRODUCT.md)：页面、状态和结果口径。
- [系统架构](docs/ARCHITECTURE.md)：数据流、共享预算和数据表。
- [运行与排障](docs/OPERATIONS.md)：部署、备份、迁移、日志和验证。
- [性能与完整性审计](docs/PERFORMANCE_AUDIT.md)：历史条件、实测数据及结论边界。
- [其他数据源测试结果](docs/其他数据源测试结果.md)：已移除数据源的实测封控机制与结论。
- [设计规范](DESIGN.md)：界面与交互约定。

仅在明确授权范围执行非破坏性核验，不默认开启端口扫描、AXFR 或接管检查，不通过代理轮换硬绕过 429。精选来源仅增强现有代理池，不恢复旧“查询代理”模块，不提供账号体系或租户隔离。API 不回传代理密码、Cookie 或情报 Key；`.env`、备份和真实代理配置均不应提交到 Git。

YMICP 上游来源及许可见 [third_party/ICP_Query](third_party/ICP_Query)。子域名工作流参考 OneForAll，未复制其 GPL-3.0 源码。

## 子域名模块化引擎与密钥中心（迁移 050）

子域名引擎位于 `app/subdomain_engine/`，保留 `app/subdomains.py` 的原有导出。来源按页流式产出，整次根域任务共用有界 DNS 队列（4096 / 128 并发）与独立 HTTP 队列（容量 128 / 动态工人数、进程上限 160）；数据库中的 DNS 结果充当 HTTP 持久待办，慢站点不会挡住下一来源。常规 DNS / SRV 的 26 次 Alidns HTTP 已替换为系统异步 DNS；不使用硬编码公共 DNS。

默认启用 crt.sh、CertSpotter、HackerTarget、RapidDNS、urlscan、Wayback、DNS 记录与 SRV。IP138、查子域、Robtex、MySSL、Racent、Chaos 数据集为可选实验源；站点元数据须显式 `checks=web_metadata`。OTX 与 DNSDumpster 必须配置官方 API Key；23 个历史失效源已从目录与页面彻底移除，任务历史证据保留。其他测绘 / 情报源见后端目录接口，缺少必填凭证时零外网请求。子域名通用 HTTP 使用检测成功的手动入口及经两级测活并自动准入的 `global_ok` 持久池，支持通用 SOCKS4；overseas_pool 额外要求海外地域。Hunter 的 cn_pool 只接受明确国内的已验证手动入口或具有 `icp_ok` 的已批准非 SOCKS4 入口；unknown 不当作国内入口，公开通用候选不会因标注 cn 而进入 ICP / 天眼查 / Hunter。

手动代理的 POST / PUT `/api/v1/settings/manual-proxies[/{id}]` 支持可选 `region_hint: cn|overseas|unknown`，由用户确认地域后设置；省略时保持原标记。不通过出口 IP 探测推断地域。PUT 默认 `keep_password=true`：地址未携带新密码时保留数据库中的原密码；地址未携带 username 且未显式 `clear_password=true` 时同时保留原 username（避免只改端口后组装出 `:secret@host`）。只有提供新密码 / 新 username 或显式 `clear_password=true` 才覆盖；`clear_password=true` 与 URL 中的新密码同时提供会返回 422，而 `keep_password=false` 与 `clear_password=true` 可同时使用（均表示清空）。手动代理地址默认拒绝环回、链路本地、云元数据与内网目标（`PROXY_ALLOW_PRIVATE_ENDPOINTS=true` 才放行）。

049 的池节点地域列为 `region`，050 的手动入口列为 `region_hint`；读取优先采用有效 `region`，unknown / 缺省再读有效 hint，不把 unknown 当 cn。总览的 routable / ready / cooling / probing / dead / disabled 与 cn_ready / global_ready 同时覆盖两类池；未批准公开候选不计为可路由。Hunter 子域采集和代理池使用同一加密 Key 与 `hunter:<SHA256(key)>` 共享发送槽，URL-safe base64 查询不传时间范围。

新增接口：

- `GET /api/v1/settings/subdomain-sources`
- `PATCH /api/v1/settings/subdomain-sources/{source_id}`（可选 `If-Match: "revision"`，冲突返回 412）
- `DELETE /api/v1/settings/subdomain-sources/{source_id}/credentials`（幂等，可选 `include_public=true`）
- `POST /api/v1/settings/subdomain-sources/{source_id}/test`（connectivity / credentials；临时凭证不保存；10 秒截止）
- `POST /api/v1/settings/subdomain-sources/test-batch`（最多 5 并发）
- `GET /api/v1/subdomain-runs/{run_id}/sources`（结构化完整性与来源统计）

创建任务的原 `options` 仍有效，新增 `source_selection={mode: all_enabled|free_only|custom, source_ids: [...]}`、`dictionary=small|medium|large`、`checks=dns_only|web_metadata`；也接受这三项顶层字段。free_only 强制可选 Key 源匿名查询且缓存按权限隔离。结果接口支持 `source` 与 `http_alive=all|alive|dead`，结果可附 `cdn` / `wildcard_reason`。明确输入的子域范围不再自动扩大为注册根域。

未传 source_selection 保留旧版布尔默认值；明确传入新版来源策略时，未指定的 brute_force / deep_scan / http_probe 默认 false，须显式开启，避免仅选择来源却隐式增加字典与站点请求。

凭证用 Fernet 认证加密并绑定 source_id。API 只回 configured 布尔与 email / zone_id 等非秘密字段，不回明文、密文或密钥片段。PATCH 省略凭证保持原值，空串 / null / 掩码返回安全 422；显式 DELETE 清除秘密且保留 enabled 意图。旧 FOFA/Hunter 设置与 Hunter 代理池共用同一加密行，旧 PUT 的空串清除语义保留。

| 变量 | 默认值 | 含义 |
| --- | --- | --- |
| `SUBDOMAIN_CREDENTIALS_KEY` | 无 | API / worker 共用的 Fernet 主密钥；禁止提交 Git |
| `SUBDOMAIN_CREDENTIALS_KEY_FILE` | 无 | 主密钥文件（受限挂载）；环境密钥优先 |
| `SUBDOMAIN_CREDENTIALS_ENV` | production | 仅显式 development / test 允许自动生成本地密钥 |
| `SUBDOMAIN_CREDENTIALS_DEV_KEY_FILE` | ~/.local/share/asset-workbench/subdomain.key | 开发 / 测试稳定 0600 文件；多进程须共用同一路径 |

生产缺密钥时企业采集、ICP、代理池、设置页与 worker 循环继续运行；已存密文只让对应来源显示 `configured=false` 和 `credential_error`（`CREDENTIALS_KEY_UNAVAILABLE` / `CREDENTIALS_CORRUPTED`），单个源目录条目不会拖垮整个 `/settings/subdomain-sources`，清空该源凭证后可重新配置。`/api/health` 只读返回 `credentials_key_ok`，损坏 / 错钥 / 跨源密文不回退旧明文；`/api/v1/proxy-pool/settings` 返回具体错误码而不是笼统 503。部署迁移、备份与离线基准见 [运行与排障](docs/OPERATIONS.md)。


批量导入 `/settings/manual-proxies/batch-import` 与 `/proxy-pool/manual` 支持 `only_healthy` 布尔参数（API 默认 false 兼容旧客户端，界面批量导入默认 true）；只删除明确 `400/404/502` 的新候选（配置无效或连接 / 认证失败），遇到共享冷却 `429`、入口冷却 `409` 或限流服务 `503` 时保留为 `configured` 并在响应 `deferred_cooldown` 与 `notice` 中提示待复检，绝不把冷却中的正常代理误删。已有条目永远不在导入测活中删除。

### 运行中的天眼查入口恢复

企业查询按需刷新代理资格快照，同一 provider 最多每秒读取一次精简代理配置。原配置入口通过正常 tyc_ok 检测后可以参与尚未完成的任务；未验证入口不获准加入。企业及分页并发随当前可用容量补位，仍受既有全源上限约束，投资每入口 50/min 预算与冷却不重置。

ICP 运行日志新增 `icp_phase`、`icp_queue_take`、`icp_input_batch` 和 YMICP `icp_budget_timing`，用于区分输入等待、排队、路由等待、页面服务与落库；不改变缓存 TTL、认证、限流或结果完整性规则。详见运维文档的 ICP 耗时归因。

投资页收到 302004、明确登录或 HTTP401/403 后，先在 allocation lock 之前写入本页暂停并短暂冷却该出口，再换下一个 verified 出口；本页全轮被拒时按 60 秒起、翻倍到 600 秒退避，仍留在此任务队列中重排。终态只有四种：成功；每个当前 tyc_ok 出口在最近 10 分钟内都至少两次明确拒绝（`denials_persistent`）；达到每页 8 个有请求轮次或 30 分钟硬截止（`retry_budget_exhausted`，明确标记不完整；截止后不再领取新票、不再发新包）；取消 / 租约丢失。上限或拒绝终态会列出被 419 / 冷却 / 预算挡住的出口及原因，被跳过的出口不计作拒绝证据；419 出口不会被静默从证据里删除。`skipped` 逐项含 `scope`、`reason`、`http_status`、`delay_seconds`、`asked_before`、`sent`、`observed_at`；reason 包括 `not_asked`（未领票）、`paid_but_not_sent`（已领票但截止拦在发送前）、`sent_without_denial`（已发包但无拒绝证据）、`in_flight_before_deadline`（在途拒绝跨过截止，仅诊断，不计入拒绝证据）以及 `egress_cooldown` / `investment_cooldown` / `budget_deferred`。跨截止的在途 302004/401/403 记录在终态 `in_flight` 并标 `in_flight_before_deadline`，不会写入 `evidence`。已排队但未领票的请求会看到暂停 / 冷却，不会在拒绝响应后补发；已领票在途请求正常收尾且保留预算。429 仍按完整 Retry-After 停止，不伪造成功或额度耗尽。

ICP 失败后的备用入口探测/预热由现有激活任务统一管理；失败页先释放本地入口并允许重试已就绪入口，不再同步等待备用认证完成。共享页面租约、物理预算、认证及退避规则保持，任务结束或取消时回收备用激活。
