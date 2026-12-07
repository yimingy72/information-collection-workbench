# 子域名引擎与加密配置中心验证（2026-12-07）

实现遵循冻结的 Phase-2 跨轨契约，迁移号为 050；原 Phase-1 OpenAPI 是设计输入，冻结契约明确更新了 retired 分类、DNS 空代理模式、If-Match 可省略及向后兼容字段。未修改企业 / ICP provider、Hunter 代理池实现、proxy_sources 或 frontend。未复制 OneForAll GPL 源码。

## 来源清理

目录共 60 项：25 supported、12 experimental、23 retired，活动采集器 37 个。

| 分组 | 实施 |
| --- | --- |
| 默认核心 | crtsh、certspotter、hackertarget、rapiddns、urlscan、wayback、dns_records、srv_records |
| 可选实验免密 | ip138、chaziyu、robtex（NDJSON）、myssl、racent、chaos_dataset、web_metadata；后者须显式 checks=web_metadata |
| 密钥 / 可选 Key | FOFA、Hunter、Quake、ZoomEye .ai v2、Shodan、Censys Platform v3 PAT、SecurityTrails、VirusTotal v3、Chaos、FullHunt、GitHub、Cloudflare 自有 Zone、Netlas 匿名 / Bearer、LeakIX、BeVigil、OTX、DNSDumpster 官方 API、ThreatBook、Chinaz、DNSDB、CIRCL、BinaryEdge |
| 退役、永不派发 | bufferover_dns、threatcrowd、riddler、spyse、entrust、sonar_omnisint、ipv4info、riskiq_legacy、sitedossier、ptrarchive、cebaidu、wzpc、ximcx、wuzhui、exalead、anubis、dnsgrep、netcraft、windvane、subdomain_center、threatminer、commoncrawl、sublist3r |

OTX 不再免密，DNSDumpster 不抓网页验证码。退役说明保留 Phase-1 的解析失败、403 挑战、503、超时、业务 code 999 或 TLS 错误等证据边界，并非对所有暂时失败宣称永久停服。Netlas 的匿名 / Key 缓存分开。所有实际来源仍取决于账户权限、配额与代理链路，离线适配器测试不证明真实套餐允许枚举。

## 流水线与基准

脚本：`PYTHONPATH=backend /tmp/workbench-test-venv/bin/python scripts/benchmark_subdomain_stream.py --repeats 3`。从 git 对象 `34f8585` 加载旧实现，对相同 13 个来源回放；每来源另加约 20% 共享候选，DNS 夹具 1 ms、HTTP 夹具 50 ms、HTTP 并发同为 20，三次取中位数。旧 / 新均使用模拟仓储，不测 PostgreSQL 网络成本或生产站点 SLA；不使用真实代理、密钥或目标。

完整机器结果：[subdomain-stream-20261207.json](benchmarks/subdomain-stream-20261207.json)。

| 去重结果数 | 首条持久化 旧 / 新（秒） | DNS p90 旧 / 新（秒） | DNS p90 提速 | 全流程 旧 / 新（秒） | 全流程提速 |
| --- | --- | --- | --- | --- | --- |
| 13 | 0.174 / 0.076 | 0.699 / 0.075 | 9.31× | 0.804 / 0.147 | 5.48× |
| 1,320 | 0.095 / 0.080 | 3.127 / 0.161 | 19.47× | 3.644 / 3.496 | 1.04× |
| 10,560 | 0.333 / 0.369 | 26.314 / 2.728 | 9.64× | 29.315 / 28.796 | 1.02× |

所有回放均零漏报、零 sources 并集错误，HTTP enrichment 全部写完才结束。大批量场景首条持久化没有改善，最终 HTTP 吞吐也受相同并发下限约束；**未达到全流程普遍 10×**。阶段提速来自消除逐来源 HTTP 批屏障。独立 DNS 记录回放确认旧 26 次 Alidns HTTP / 根变为新 0 HTTP / 根，26 个原生系统 DNS 查询；不把该请求数变化直接折算为生产耗时。

队列饱和回归另验证：6,001 个候选、HTTP 全部挂起且队列满时，下一来源的尾部 DNS 与持久化仍完成，释放 HTTP 后全量 enrichment 结束。恢复任务中已有结果 ID 与新 DNS 并发时不会跳过 HTTP enrichment。字典规模为 small=282、medium=1,941、large=5,839，small 覆盖所有原 148 词。

## 安全与兼容验证

- Fernet 密文中不含原文；跨 source_id 复制、损坏与错钥报安全错误。生产密钥缺失明确 503；开发 / 测试须显式启用，0600 文件原子发布且稳定复用。
- PATCH 省略保留，空串 / null / 掩码安全 422；DELETE 幂等且保留 enabled / 非秘密值，If-Match 冲突 412；临时凭证不保存，过时测试不覆盖新配置。
- 仓储事务迁移旧 FOFA / Hunter 并清空明文；Hunter 池与子域名读取同一解密入口。旧 PUT 模型保留空串，回归确认可显式清空且省略保持原 Key。密钥状态接口不返回明文、密文或首尾片段。
- 所有 33 个 HTTP 数据适配器都有正常 JSON / NDJSON / HTML 夹具及 401 / 403 / 429 矩阵；另测业务错误 200、验证码 200、跨域分页阻止、超过旧三页、未配置 required Key 的采集 / 两种测试模式零请求。
- DNS 覆盖系统 resolver 配置、A / AAAA 并发、CNAME / TTL / 短负缓存、singleflight、取消、临时失败重试、根 / 嵌套泛解析与版本化 CDN 后缀。HTTP / 元数据固定公共 IP，保留 Host / SNI，限制重定向范围和端口。
- 新目录 / PATCH / DELETE / 单测 / 批测 / 任务来源端点走 ASGI 离线契约测试；结果过滤覆盖游标分页。批量测试并发不超过 5，单源测试硬截止 10 秒，付费 / 成本不明诊断受额度开关保护。

全量命令 `/tmp/workbench-test-venv/bin/python -m pytest backend/tests -q`：**717 passed, 36 skipped, 2 warnings, 0 failed**。36 项为原有隔离 PostgreSQL 测试，需要 `WORKBENCH_TEST_DATABASE_URL`；两个 aiohttp 弃用警告来自既有本机协议测试。迁移 050 与仓储 139 条静态 SQL 已通过 pglast 解析。

本机缺少 Docker CLI / 本地 PostgreSQL 服务，因此没有容器重建、真实数据库迁移执行或账户实弹诊断；部署前须按 OPERATIONS 注入共享主密钥并用 Dockerfile.local 重建 api / worker，协调方评审后依序合入，PR 不合并。
