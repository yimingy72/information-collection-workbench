# 三轨后端合流与端到端 10x 验收（2026-12-07）

PR #22 已合入 main，本分支通过两个 no-ff merge 完整合入 PR #20 / #21，再补齐四处跨轨衔接。代表性场景 S 三次交错离线回放的端到端中位数为 **4048.0522 → 354.1638 秒，11.43x**；企业、投资关系、主机及 HTTP 富化结果 hash 完全一致，零遗漏。真实隔离 PostgreSQL 全量测试 **865 passed / 0 failed / 0 skipped**，迁移 001..050 全部顺序通过。

这是实际代码在确定性 I/O 下的离线回放验收；HTTP / DNS、时钟及仓储由夹具替代，**不是生产目标或 PostgreSQL 吞吐测量**。数据库约束由独立的真实 PostgreSQL 测试验证。未向工信部、天眼查、FOFA、Hunter 或其它第三方发起实弹查询，未修改 frontend，PR 不合并。

## 代码与复现

- main / PR #22：`46c4cc23c69a9b6eecb8889bc5c99d75b2bb2eb4`。
- PR #20：`6d94a0f0213c75af5405cdf070a6238ccc7d1e1b`；合流提交 `a1cc0a3`。
- PR #21：`08a09fabfc2a95dc81f2d3ce93b3a8b860966e98`；合流提交 `8bd194a`。
- 最终被测代码：`11603527b90dc85116be2524fe375025545430f1`；回放启动及结束时工作区干净，后续提交只保存本报告与原始证据。
- 基线：从 Git 对象 `34f8585f6a0a8b4b198de394533298dae1d4b8ce` 加载旧 collector / provider / paginator / ICP 与旧子域引擎。
- [完整逐次 JSON](benchmarks/integrated_10x_20261207.json)、[完整 PostgreSQL pytest 输出](benchmarks/integrated_10x_pytest_20261207.txt)。

```bash
WORKBENCH_TEST_DATABASE_URL=postgresql://orca@127.0.0.1:55473/workbench_integration_test \
PROXY_SOURCES_TEST_DATABASE_URL=postgresql://orca@127.0.0.1:55473/workbench_integration_test \
SUBDOMAIN_CREDENTIALS_ENV=test \
  /tmp/workbench-test-venv/bin/python -m pytest backend/tests -q

/tmp/workbench-test-venv/bin/python scripts/benchmark_10x_replay.py \
  --repeats 3 --output /tmp/icw-integrated-10x-final.json
```

测试使用本机独立初始化的 PostgreSQL 14 临时集群，监听 127.0.0.1:55473；每项集成测试另建随机 schema 并清理。完整迁移测试逐一核对 50 个文件和 schema_migrations 记录，并再次 migrate 核对幂等。最终用时 **53.36 秒**，只有两项既有 aiohttp 弃用警告。验收后停止并清理本任务创建的集群数据，保留原有 PostgreSQL 解压文件与其它任务目录。

## 固定输入与实际执行边界

S 固定为 1280 企业、3000 投资页、1280 ICP 结果、1279 投资关系、70 根域、10000 子域名、40 个独立健康出口；企业结果缓存与来源结果缓存均无命中，未配置任何付费 Key，无故障注入。投资页 1 秒、每出口计划 50/min；ICP 热页 3.5 秒、冷页 15 秒，按冻结 S 的每四页认证模型，保持每入口 5/8 秒、完成后 0.4 秒及全局 40 页面租约。

本次删除原先只计算 HTTP 槽位的 downstream_model。两侧实际执行完整企业 / ICP 阶段，结束后将持久化的 70 个唯一根域交给各自真实子域引擎；**不假设跨任务自动启动或提前重叠**。两侧均选择相同完整 crt.sh 夹具，不启用字典 / 深扫 / web_metadata；来源 HTTP 50ms、DNS 1ms、站点 HTTP 1 秒。来源适配器解析响应后产出候选，真实 DNS 队列、泛解析检测、结果落库接口、HTTP 探测与最终刷写屏障均执行。存储为内存仓储，当前引擎通过实际 subdomain_http_page 持久待办接口读取。

基线保持原生 20 HTTP 槽；候选工人数从实际 global_ok 路由计算为 160，实际同时在途最高 143。候选子域阶段移除全部手动入口，HTTP 必须经已批准、两级测活标志完整的 049 通用池；不靠默认 ICP 路由或直连完成。真实 ProxyPoolTransport 的轮转、入口共享许可及响应关闭释放逻辑参与回放，只有底层代理网络适配器替换为 MockTransport。单入口观测峰值旧 / 新为 2 / 5，均低于 8；同一目标 host 的串行与 0.4 秒完成间隔保留，独立回归测试验证 429 不重试其它入口 / 协议。

单调时间在事件循环无可运行回调时跳至下一个定时器，每轮统一增加 1 微秒防止浮点边界空转。表内为确定性服务时间，不是脚本墙钟时间；CPU / RSS 与每次原始计数在 JSON 中。旧 / 新交错执行，至少三次，公布中位数与 p95。

| 口径 | 旧中位数 / p95（秒） | 新中位数 / p95（秒） | 倍数 |
| --- | ---: | ---: | ---: |
| S：企业穿透 + ICP 核心 | 3548.0001 / 3548.0001 | 284.1002 / 284.1002 | 12.49x |
| S：实际子域来源 + DNS + HTTP + 刷写 | 500.0520 / 500.0520 | 70.0636 / 70.0636 | 7.14x |
| S：以上全部端到端 | 4048.0522 / 4048.0522 | 354.1638 / 354.1638 | **11.43x** |
| 纯 ICP 冷缓存：2546 主体，独立口径 | 26168.6123 / 26168.6123 | 497.9003 / 497.9003 | **52.56x** |

纯 ICP 不包含投资和子域阶段，按实际 20 秒认证 TTL / 8 秒提前续期、四次使用阈值执行。其大倍数来自旧调度器将正常认证误认为冷页压力后持续收缩、轮转导致更多认证过期；不表示网络服务变快，也不是历史生产 2546 页样本的同条件复测，不能推广为所有 ICP 查询的承诺。

## 完整性、预算与四处衔接证据

每次 S 两侧均保留 1280 企业、1279 关系、70 根域与 10000 个完成 HTTP 富化的主机；来源请求均为 70，系统 DNS 夹具查询均为 10210（含 210 泛解析探针），站点 HTTP 均为 10000。比较全部三次、两侧四种集合 hash，且逐个核验预期主机、状态 200、标题与来源并集。富化 hash 比较 hostname、根域、IP、canonical_name、HTTP URL / 状态 / 标题与来源；crt.sh / crtsh 统一为同一显示标签，新引擎附加的 CDN 等元数据不要求与旧引擎等值，所有主机均参与对比。

| 集合 | S 两侧共同 SHA256 |
| --- | --- |
| 企业 / 备案 | `62a310e9f678fe557048c95e6a8188f90fae1d032effac8acdde97fbe41cd63e` |
| 投资关系 | `e119876032d5e738170677cc027d627f75d7ed9fbf24a17371d9ffb5eb350583` |
| 主机 | `0f341a5aaa233e9d676597ab951c17a25a3d5382897ce0bc353bb83d4052e04b` |
| HTTP 富化 | `66b5314e226d8812a642c00b03bd76434f4d8c5e9cf047e26cc244639a277df1` |

投资物理请求旧 / 新均 3000，分别使用 1 / 40 出口，入口每分钟实际峰值 50 / 30，不突破 60 硬上限。S 的 ICP 页面尝试旧 / 新为 1280 / 1283，含认证 HTTP 为 2288 / 2306；纯 ICP 页面尝试均 2550，含认证 HTTP 为 8787 / 4524。重试未隐去，两侧 ICP 租约峰值均 40。每次物理 ICP 请求断言每入口串行、5/8 秒及 0.4 秒完成间隔；真实共享数据库约束与跨进程行为另由全量测试验证。

新增 `test_cross_track_integration.py` 的 25 项回归与既有 840 项共同验证：

1. **通用池衔接**：pool / overseas_pool 使用 global_ok，两级检测与显式准入、地域、停用、冷却过滤生效；纯通用池可创建子域任务但不能创建 ICP 企业任务。SOCKS4、未准入及只有 global_ok 的节点不能进入国内 Hunter / ICP，失败不直连。
2. **地域与迁移**：049 池保留 region、050 手动表增加 region_hint，优先已知 region 再取有效 hint，unknown 不默认为 cn。真实数据库连续应用 001..050、核对全部 50 记录并验证重复迁移幂等；历史时间戳测试使用当前 JSON codec 和增量元数据表，同时保留原时间戳修复断言。
3. **动态 HTTP**：0 / 1 / 5 / 10 / 40 / 100 条路线容量分别为 1 / 4 / 20 / 40 / 160 / 160（零路由在任务门禁前拒绝）；真实流水线 1 / 10 / 40 隧道分别达到 4 / 40 / 160 工人并完整刷写全部输入。另验证跨客户端同一入口 8 连接上限、正文生命周期 / 预读响应许可释放和目标 429 不轮换重试。worker 同时保留 typed incomplete 与持久来源 incomplete 判断。
4. **总览 / Hunter 单一真相**：overview 正确聚合 routable / ready / cooling / probing / dead / disabled / cn_ready / global_ready，未批准候选不计可路由；overview、progress、proxy-pool/settings、proxy-sources 和 subdomain-sources 同时响应。Hunter 加密行经 source PATCH 与池 PUT 双向写入、经两侧清空同步消失，旧明文列保持空；API 不输出明文、片段或密文。Hunter 采集器复用 app.hunter 的 URL-safe base64 与无时间范围请求，两处消费者使用完全相同的 hunter:SHA256(key) 发送槽。

三组路由、safe_validation_error / SourceFailure 处理器、048 / 049 / 050、httpx-socks / dnspython / cryptography、PR #22 遥测与 SSE drain、PR #20 proxy_pool_step、PR #21 结构化完整性均保留。四份产品 / 架构 / 运维文档同步更新，无 frontend 改动。

## 部署与剩余边界

本机没有 Docker 命令，无法执行 Dockerfile.local 的 api / worker 镜像重建；本任务未重启或部署生产服务。受控部署时仍需重建镜像、顺序应用迁移、共享 Fernet 主密钥并保留原预算数据库；不得重新建库重置配额。隔离 PostgreSQL 测试与离线回放已完成，真实目标上的吞吐验收仍须协调方另行点名授权，集成 PR 保持未合并。
