# Codex2API 源码分析与选型建议

> [目录](../README.md) · 源码分析 · 1/7

分析对象为 [james-6-23/codex2api](https://github.com/james-6-23/codex2api) 的 [main 分支快照 c5f0b27](https://github.com/james-6-23/codex2api/tree/c5f0b276429130f336ab5c5765594893a8ef94ba)，提交日期为 2026 年 12 月 22 日。

**选型结论**　如果团队已经有获准使用的多个模型来源，需要统一发放调用密钥、分配额度、管理账号健康和追踪请求，值得做小范围验证。最值得复用的部分是调度器、凭据刷新协调和跨协议流式转换。如果目标是面向外部客户按量收款，建议先解决上游授权、集中限流与账务对账，再决定是否采用。

## 1. 系统边界

网关对客户端发放自己的 API Key，管理员单独配置可用的上游凭据。客户端使用相同的服务地址，实际能调用哪些模型，由入口协议、Key 权限、模型映射、上游能力和当前健康状态共同决定。网关本身不提供模型推理算力，也不会产生额外的上游额度。

| 组件 | 职责与阅读入口 |
| --- | --- |
| 启动与管理 | Go 1.26.12、Gin、React 19、Vite 8。前端构建后嵌入 Go 二进制。代理、管理后台和后台任务在同一服务进程运行。见 [构建步骤](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/Dockerfile#L6-L46)、[服务组装](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/main.go#L415-L569) |
| 请求处理 | [接口注册](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L3443-L3475)涵盖 Chat、Responses、Messages、图像、视频、模型列表等。Responses 支持 HTTP 和 WebSocket，Chat 支持 SSE 流式输出 |
| 账号与会话 | [会话选择](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L7891-L7922)、[索引调度](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/fast_scheduler.go#L166-L203)、[凭据刷新](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh.go#L19-L55) |
| 数据与缓存 | PostgreSQL 或 SQLite 保存账号、配置、用量与预算。Redis 或进程内缓存承担热点数据和上下文复用。部分状态只存在于进程内。见 [缓存初始化](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/main.go#L301-L356) |

[六类上游](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/README.zh-CN.md#L98-L105)包括 Codex、Claude、Grok、Antigravity、Kiro 和 OpenCode。原生 Claude 渠道走 Messages，Chat 和 Responses 的账号筛选会排除该渠道，包含 Setup Token 和 API Key 形式的 Claude 账号。Grok 支持图像和视频。Antigravity 的 Google API Key 路径仍为实验功能，默认关闭。见 [渠道过滤](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L514-L584)、[Claude 账号类型](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/claude_account.go#L55-L68)、[Google 适配说明](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/docs/ANTIGRAVITY.md#L1-L16)。

## 2. 一次 Chat 请求如何完成

以客户端调用 `POST /v1/chat/completions`、最终选中原生 Codex 账号为例。

1. **校验请求。** [鉴权中间件](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L3561-L3640)检查 Key、启用状态、有效期及 IP 规则。默认未配置任何对外 Key 时拒绝普通调用。管理密钥和客户端 Key 用途分开。
2. **确定模型和协议。** [ChatCompletions](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L7668-L7846)解析模型映射，检查模型权限及提示词策略，再由 [TranslateRequest](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/translator.go#L1982-L2032)转换聊天历史和工具。原生 Codex 路径会过滤部分采样和输出长度参数，例如 `temperature`、`top_p`、`max_tokens`。依赖这些参数控制行为或成本的应用需要逐渠道验收。见 [参数处理](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/translator.go#L2814-L2844)。
3. **挑选可用账号。** 先将账号范围收窄到符合渠道、模型和预算的集合，再考虑会话复用、优先级、健康档位、负载及冷却。依赖上游状态的续接请求可能需要保留原账号。见 [候选过滤和选择](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L7824-L7896)、[有状态续接](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L7891-L7912)。
4. **向上游发送并处理响应。** 原生 Codex 默认指向 ChatGPT 的 Codex 后端，另外也有独立的 Responses 中转实现。客户端请求非流式时，网关可以先聚合上游事件再返回 JSON。流式路径还要还原工具名称、拼接参数、处理结束状态。见 [上游地址](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/executor.go#L397)、[流式转换](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L8408-L8540)。
5. **回写结果。** 网关记录用量，并按本次结果更新健康状态、会话绑定和并发占用。重试能否切换账号取决于错误、预算、是否开始向客户端输出及会话状态。见 [请求结束逻辑](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L8901-L8918)。

**实际影响**　客户端能列出模型，只能证明目录可见。验收时应覆盖多轮工具调用、结构化输出、长上下文续接、流式断线与取消，尤其要比较不同上游返回的参数和用量。

## 3. 调度器的价值和边界

- **动态并发。** 以基础并发 8 为例，按默认档位折算，健康、降级、高风险、禁用分别为 8、4、1、0。账号覆盖设置、额度保护和节奏控制还会改变最终值。见 [并发折算](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L1076-L1113)和[健康评分](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L1428-L1504)。
- **调度模式。** 设置页提供轮询、剩余额度优先、顺序耗尽和 5 小时临近重置优先。第四种 `reset_5h_first` 在同优先级、同健康档位中优先选择有效 Codex 窗口较早重置的账号。README 概览只列了前三种。见 [设置页选项](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/frontend/src/pages/Settings.tsx#L2813-L2819)和[重置策略](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/docs/RESET_5H_PRIORITY.md#L1-L20)。
- **调度引擎。** `legacy` 扫描账号池，`shadow` 沿用旧引擎结果并采样比较，`indexed` 使用分层索引和按需唤醒。等待队列按 Key 轮转，在同一 Key 中优先唤醒最早能获准的请求。见 [引擎与观测指标](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/docs/CONFIGURATION.md#L356-L374)、[队列设计](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/scheduler_wait_queue.go#L25-L45)。
- **多实例并发。** 账号调整可经数据库事件表同步，部分冷却可共享。每个进程用本地原子计数占用并发名额。若三个实例都能使用同一账号，各自允许 2 个并发，在其他限制不生效时，合计可能达到 6 个。需要全局硬上限时，应按账号分区或另设共享准入控制。见 [并发占位](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L7329-L7348)、[跨实例边界](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/docs/CONFIGURATION.md#L370-L374)。
- **凭据刷新。** Codex 刷新先取得租约并重读最新状态，再登记本次刷新尝试。遇到已轮换的凭据可以复用并发请求的刷新结果。这个设计减少了多个进程重复消耗同一刷新令牌的机会。见 [刷新流程](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh.go#L19-L110)。

## 4. 上线前应先核对的事项

| 事项 | 源码或文档结论 | 建议 |
| --- | --- | --- |
| 用量与金额 | 常规用量先进入内存，批量落库时一并更新 Key 金额。缓冲[上限 20,000 条](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/database/postgres.go#L266-L269)，溢出会[丢弃最旧记录及其额度累加](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/database/postgres.go#L4675-L4709) | 对 `dropped_total` 增量和积压告警。涉及收款时建立持久化账本、幂等入账与上游对账 |
| 模型周请求数 | [独立事务和请求去重](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/database/api_key_model_request_limits.go#L203-L281)。同一请求对同一规则的内部重试只算一次。已尝试转发后失败、取消或超时也可能计次 | 将调用次数、成功次数和金额分别展示。检查[周预算口径](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/docs/CONFIGURATION.md#L623-L629) |
| 重试与费用 | [持续重试](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/docs/CONFIGURATION.md#L376-L404)默认关闭。若启用，某些媒体任务可能被上游重复生成和扣费 | 初期保持关闭，分别观察客户端重试与网关重试，核对上游实际扣费 |
| 上下文留存 | SQLite 文件主库配内存缓存时，默认另写 `response-context.db`。[磁盘层默认 48 小时](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/docs/CONFIGURATION.md#L301-L315)，读取会顺延。提示词审计有单独开关 | 按数据要求决定是否设置 `RESPONSE_CONTEXT_STORE_PATH=off`。关闭后验证重启及缓存淘汰对续接的影响 |
| 凭据保管 | [Antigravity 文档](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/docs/ANTIGRAVITY.md#L303-L309)明确说明 Google API Key 在数据库凭据字段中明文保存，导出文件可能含有效密钥 | 限制后台、数据库、备份和导出文件的访问，配置密钥轮换。其他渠道应单独核对 |
| 服务可用性 | [健康检查](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/main.go#L688-L714)主要反映进程及账号池锁状态，可用账号数为零也可能返回 HTTP 200 | 分开观察进程存活、可调度账号、指定模型请求是否成功、首字延迟和 429 比例 |

### 授权范围需要单独核对

[OpenAI 个人使用条款](https://openai.com/policies/terms-of-use/)限制共享个人账号或凭据。[Google Antigravity FAQ](https://antigravity.google/docs/faq/)明确限制在官方运行环境外直接使用其 OAuth 凭据，以及跨用户汇集个人权益。团队部署应选用授权范围覆盖实际业务的接口和账户，逐个渠道确认。项目[自述为 MIT](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/README.zh-CN.md#L433-L437)，同一段也写有学习研究用途声明。该快照根目录未见独立 LICENSE 文件，第三方组件有各自的许可文件。计划再分发时，建议先向维护者核实项目许可文本。

## 5. 试运行与二次开发

**单机试用**　选 [SQLite Compose](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/docker-compose.sqlite.yml)，默认仅映射到本机。**团队试点**　选 [PostgreSQL + Redis Compose](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/docker-compose.yml)，从单个应用实例开始，显式配置宿主机绑定地址、管理密钥与数据库密码，限制管理入口，按应用发放不同 Key。标准模板默认映射所有网卡。两个预构建模板都引用 `latest`，而[镜像工作流](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/.github/workflows/docker-image.yml#L1-L16)由版本标签或手工触发。建议固定已验证的镜像摘要并记录实际构建版本。

建议先用获准的测试账号和模拟上游验收以下场景。

| 测试 | 观察结果 |
| --- | --- |
| 串行与并发运行同一组工具调用，覆盖流式和非流式 | 工具名、调用 ID、参数、停止原因、实际生效的输出限制 |
| 模拟 429、上游超时、客户端取消、流式中断 | 每次上游尝试次数、首字延迟、并发释放、是否重复输出 |
| 模拟数据库写入延迟、应用重启和双实例分流 | 用量积压、丢弃数、周预算一致性、单账号总并发、续接成功率 |

**维护成本**　按 Git 跟踪文件统计，非测试 Go 文件 727 个，共 302,559 个物理行，含空行和注释。Go 测试文件 996 个。单个文件中，`admin/handler.go` 有 14,424 行，`auth/store.go` 有 13,562 行，`proxy/handler.go` 有 10,326 行，`frontend/src/pages/Accounts.tsx` 有 15,532 行。新增渠道时，建议先固化协议、重试与计费的回归样例，再将渠道差异收拢到独立适配器，减少在几个大文件中同时修改逻辑。

## 6. 验证范围

- 本地浅克隆并阅读源码、配置及最近提交。分析时参考的 [GitHub 发行版](https://github.com/james-6-23/codex2api/releases/tag/v3.3.1-ip-allowlist) 为 `v3.3.1-ip-allowlist`。本文以提交快照为准，没有验证该发行版与镜像内容一致。
- [该提交的 GitHub Actions CI](https://github.com/james-6-23/codex2api/actions/runs/50922250888) 共 10 项任务全部通过，包括 Go 测试、6 个竞态检测分组、PostgreSQL 兼容性、前端和静态检查。工作流见 [CI 配置](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/.github/workflows/pr-check.yml)。
- 本地使用 Node.js 24.24.0，抽跑 11 个前端测试文件，64 个用例全部通过。覆盖并发显示、账号状态、额度和重试配置、模型映射、价格预览和用量显示。没有在本机运行 Go 后端、容器或真实上游请求，没有进行压力测试。无法据此推算每秒吞吐、稳定在线账号数或真实计费误差。

---

[返回目录](../README.md) · [账号池调度与故障恢复 →](./02-account-scheduling.md)
