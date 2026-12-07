# Item 74：运行中的天眼查入口恢复

PR：https://github.com/yimingy72/information-collection-workbench/pull/34 。分支 `fix/item74-runtime-tyc-routes` 从 `origin/main=b068abe8b70d7c8b8dc9504e34f58d900d8a32e1` 创建。启动时工作区干净；旧 PR22 已于 2026-12-07 合并，旧分支与提交保留，未修改旧 PR。本次没有第三方业务请求、新生产扫描、182 写入、部署或合并。

## 根因与证据

生产已有证据 `/tmp/item72-v4-live-release/REPORT.md`：唯一任务 `11fd4f5f-f773-4de9-9432-91016c53a87c` 投资 591 页、1290 企业、1289 关系，耗时 722.753446 秒，账本只使用 d137 入口；运行期间其它入口陆续恢复。该现象本身只是线索。

源码确认根因：旧 `worker._handle_run` 和同步 `main.run_query` 只读取一次 `get_runtime_config()`，`build_providers` 将当时 `tyc_ok` 结果传给构造函数。`AnonymousTianyancha._proxy_routes` 此后只轮转游标，从未重新读取资格。`investment_concurrency` 虽为属性，其底层列表仍固定；collector 每个 BFS 层、分页每次调用另取一次容量后固定，不能及时反映恢复。

可复现对照：同一图谱的启动快照控制组始终只用 1 个入口；启用刷新组 3 次均使用 27 个入口。独立 PG 回归由正常 V4 能力检测经过本地 HTTP 服务返回合法结果，再通过原 `set_manual_proxy_tyc_result` CAS 持久化；第二入口 `updated_at` 不变、`tyc_checked_at` 更新，已运行任务自动接入它。旧路由已付 50 次预算仍是 50，新路由付 1 次。没有手工把生产入口改为健康，也没有重置预算。

## 修复

- 按协调确认契约，原样提取 `Repository.get_proxy_runtime_config()` 中两段代理查询；原完整配置接口委托它，其余读取行为保持。worker 与同步查询都注入该精简加载器。
- 同一个 provider 用刷新锁合并并发请求，每秒最多一次数据库代理快照；不逐请求读取会话、凭证及其它运行配置。能力变化按实际资格计算，不依赖不会变化的 updated_at。没有新增迁移或全池批测启动屏障。
- 正常请求和投资额度等待期间刷新，等待每秒重新检查一次；只接纳启用、未撤销、真实 tyc_ok 的入口，持久池没有显式 tyc_ok 不获默认能力。配置读取失败阻止派发，不用旧资格继续请求。
- 更新列表与预算选路共用分配锁；被移除客户端退出新选路，正在使用的客户端进入退休队列，最后一个使用者关闭。关闭及取消后不能新建客户端。禁用、删除、撤销能力最多有一秒快照缓存延迟，已经在途的请求正常收尾。
- 企业 frontier 与分页滚动补位读取当前容量，缩容不取消在途数据读取，取消时统一回收子任务。原全源请求上限、每入口 50/min、共享 PG 预算键、既有冷却和失败终止语义保持。
- POST searchCompanyV4、investListV2 参数、302004、明确登录、429、Retry-After 不改；ICP 限流、代理采集、费用、登录机制不改。

## 同一输入完整性与本地调度基准

输入来自保存的 final-query.json 中全部 1289 条投资关系；将名称映射为排序后的整数标识，保留边、持股比例与原始名称集合哈希。夹具 `docs/benchmarks/runtime_routes_graph.json` SHA256：`9c9a046335529ed3c4b645d491f032350ee563b4643d4dd61ed87ccdd964780d`。不是重新请求生产，也不是人工减少图谱工作量。

`backend/tests/benchmark_runtime_routes.py` 运行真实 collector/provider/pagination 代码，MockTransport、内存结果仓储、本地投资窗口、100 倍缩放时钟，三次交错控制/刷新对照。入口能力恢复时间是夹具设定，非线上恢复实测；物理响应模拟延迟 2ms，调度受本机同期负载影响。

| 对照 | 缩放秒三次 | 中位数 | 实际参与入口 |
| --- | --- | --- | --- |
| 启动快照控制 | 674.7261 / 682.9713 / 679.1500 | 679.1500 | 1 / 1 / 1 |
| 运行期刷新 | 72.6403 / 198.4282 / 93.0214 | 93.0214 | 27 / 27 / 27 |

本地中位数比值约 7.30，离散较大，仅用于证明启动快照瓶颈可解除；**不是线上倍数、不是线上 10 倍验收，也不是全栈 PG 性能基准**。控制组使用同一当前代码但不注入配置加载器，隔离“启动快照”因素，并非对旧提交所有行为作总性能比较。

六次结果均为 1290 企业、1289 关系、591 页，且集合哈希完全一致：

- 企业：`fa97ce44908c31cb1a7d87dae4863b8dab0fb395210d06ec93e5ae1ba77d5755`
- 关系：`ccf8250220e67dfe5c8836fed9b9d592f663eb0963f9e6d27a5fe9d5feee3b08`
- 企业/页号：`1b3d6c2eba772689c14cbcbc11355be27baff29d870b5be6762b1948f9e695d0`

另有真正本地 HTTP + 隔离 PG 整链回归：相同图谱分别通过启动快照模式与运行期第二入口正常验证恢复模式，实际落库两次均 1289 关系、覆盖 1290 企业、591 次投资页面调用，并逐条比较边集合。此完整性测试将 PG 窗口缩为 0.2 秒以缩短运行；单独入口恢复测试保持生产 50/min 参数，确认原入口预算仍为 50、新入口为 1。

## 验证与交付

受影响原测试首轮 111 passed；新增回归 10 passed，覆盖真实验证恢复、缓存并发合并、移除/禁用/撤销、在途寿命、原 CAS、预算累计、取消、读取失败、动态并发、单页失败不计零结果和同图谱 PG 完整性。首轮全量隔离 PG 1097 passed；最终独立测试库全量 **1099 passed、0 failed、0 skipped，139.92 秒**，6 项既有依赖/测试警告。最终定向回归 **10 passed，16.54 秒**，git diff --check 通过。日志见 full-final-isolated.txt 与 targeted-final.txt。

本地 PostgreSQL 14，仅监听 127.0.0.1:55484，独立目录 `/tmp/icw-runtime-routes/pg14`，测试库后缀 `_test`，不连接生产。最初 pgserver 精简包缺 pgcrypto，改用本机现有完整 PG14；没有跳过迁移或修改业务 SQL 绕过验证。最终全量使用单独数据库，避免两个测试进程同时创建扩展的初始化竞争。

复现命令：

```sh
PYTHONPATH=backend WORKBENCH_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55484/runtime_routes_final_test PROXY_SOURCES_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55484/runtime_routes_final_test /tmp/workbench-test-venv/bin/python -m pytest backend/tests -q --tb=short
PYTHONPATH=backend:backend/tests /tmp/workbench-test-venv/bin/python backend/tests/benchmark_runtime_routes.py
```

本次只改后端与文档；前端未变，工作区没有 frontend/node_modules，未运行前端构建。主机无 Docker，未本地重建镜像；部署阶段由协调方统一安排。部署后必须检查多个健康入口实际业务预算/页面参与及同目标总耗时，不能只看数据库健康节点数量。已检查 PR 的 combined status、workflow runs、reviews 和 review threads，均为空（没有可等待的 CI 或待处理 review），不把这表述为已获人工审核。代码自审及上述测试通过，PR 转 ready；仍需协调方独立审核，禁止自动合并部署。
