# Codex2API 账号池调度与故障恢复

> [目录](../README.md) · 源码分析 · 2/7

基于 [main 提交 c5f0b27](https://github.com/james-6-23/codex2api/tree/c5f0b276429130f336ab5c5765594893a8ef94ba)，提交日期为 2026 年 12 月 22 日。主线采用原生 Codex OAuth / Access Token、普通文本模型、HTTP Responses、有限重试、未指定固定账号、关闭自动清理的情形。以下是静态源码和仓库测试用例解读，未对真实账号发请求，未在本地运行 Go 后端。

**读代码时先分清三个时间尺度。** 本次请求对失败账号的排除只跟随这一次请求。账号或模型的冷却会影响其他请求。历史失败带来的评分惩罚可能延续到冷却结束之后。这三者分别决定能否换号、何时重新有资格接单、恢复后能分到多少流量。

## 1. 选号与并发控制

### 1.1 请求从入口走到账号

1. [接口鉴权](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L3561-L3644)和[调用方限额](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/apikey_limits.go#L367-L377)作用于下游 Key。网关本地拒绝的请求不会因为这个拒绝处罚上游账号。渠道和模型筛选在[上游过滤器](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L514-L583)中叠加。Key 的账号范围、模型权限、分组费用和并发预算都会影响可见集合。
2. [会话绑定](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L7911-L8001)默认采用 bounded。普通会话只在绑定仍可用时倾向原账号，默认绑定有效期 1 小时，空闲 10 分钟或原账号已不健康会触发重选判断。携带上游状态的续接有专门逻辑，不能把旧的上下文 ID 直接移给新账号。
3. [标准可用性检查](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L1514-L1599)排除禁用、暂停、错误、banned、有效冷却、额度或阈值阻断、缺少凭据的账号。还要排除本次尝试用过的账号、当前模型处于冷却的组合和不可用的代理出口。
4. [申请并发名额](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L7275-L7348)时会复查禁用标记，原子更新占用和活动请求计数，再检查派发次数限制。竞争失败时可以重新挑选。并发占位按进程计算，多实例共享数据库和 Redis 也不能保证全局并发上限。
5. [选号等待](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/retry_exclusions.go#L559-L685)的单次预算为 30 秒，覆盖同步查找和排队，客户端取消可更早终止。[legacy 在无候选时可直接退出](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L8699-L8711)，indexed / shadow 可继续等其他实例导入账号或状态变化。[队列](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/scheduler_wait_queue.go#L25-L43)按 Key 轮转，优先唤醒该 Key 中最早符合条件的等待者。

### 1.2 为什么有些账号很少接到请求

**普通新请求先比较人工调度优先级，再比较健康档位。** 如果高优先级的 warm 账号还有可用并发，它可能先于低优先级的 healthy 账号。已有绑定、指定账号和独立渠道策略要先单独判断。

- [legacy 全池扫描](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L7453-L7523)在同一优先级和健康档位内，按适用的 5 小时重置顺序、派发分、占用数比较，最终平局可随机选择。shadow 仍采用 legacy 的选择结果，另采样检查索引。[引擎选择](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/scheduler_runtime.go#L265-L280)会兼容旧版快速调度开关。
- [indexed 分桶与候选比较](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/fast_scheduler.go#L536-L694)按优先级和档位查索引。普通轮询使用游标，通常每批最多取 8 个可用候选比较实际占用，被过滤后继续补选。亲和散列路径可将窗口缩为 1。它不保证每次选出全池最空闲账号。
- [四种模式](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L9306-L9328)包括 round_robin、remaining_quota、fill_first、reset_5h_first。剩余额度优先和顺序耗尽采用相反的排序方向，见[用量比较](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/fast_scheduler.go#L675-L685)。若使用 legacy，不能假设剩余额度优先和顺序耗尽与 indexed 表现相同。5 小时重置优先在两个引擎都有专门逻辑。

### 1.3 分数、健康档位和实际并发

[评分项](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L1196-L1261)以 100 为起点。下列惩罚从最近一次相应事件开始线性衰减，时间为下降至零所需时长。

| 事件 | 初始扣分 | 衰减时间 |
| --- | ---: | ---: |
| 鉴权失效 | 50 | 24 小时 |
| 限流 | 22 | 1 小时 |
| 超时 | 18 | 15 分钟 |
| 上游服务错误 | 12 | 15 分钟 |

连续失败每次扣 6 分，上限 24 分。连续成功每次加 2 分，上限 12 分。满足条件且累计请求超过 10 次的账号可加 20 分。近期成功率、延迟和 Free 周用量也产生惩罚。[真实派发分](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L1428-L1503)还会叠加账号偏置、窗口临近重置等奖惩。

| 健康档位 | 基础分界 | 基础并发为 8 时的通常上限 |
| --- | --- | ---: |
| healthy | ≥ 85 | 8 |
| warm | ≥ 60 且 < 85 | 4 |
| risky | < 60 | 1 |
| banned | 独立标记 | 0 |

[并发折算](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L1076-L1112)还受账号、分组和系统设置影响。最近一次失败、最近 24 小时未授权、Free 周使用率及手工覆盖均可修正分档。**仍在冷却时，动态并发即使显示为 1，普通新请求也不能占用该名额。**

举例：一个无历史、无其他惩罚和加分的账号首次遇到瞬时限流，新窗口只算这一次失败，初步得分约为 100 − 22 − 6 = 72。短冷却期间接单数为 0，结束后若仍为 warm，基础并发 8 会折为 4。这个例子没有模拟并发成功、历史样本和额外配置。

## 2. 429 的分流顺序

[classify429RateLimit](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L9281-L9391)负责分类，[Apply429Cooldown](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L9395-L9481)决定实际作用范围。不能只看某个分支返回的初始秒数。以下按普通 Codex 模型的优先顺序排列。

| 优先级 | 识别依据 | 处置 |
| --- | --- | --- |
| 1 | 错误体为 usage_limit_reached，且有有效 resets_at 或 resets_in_seconds | 直接按上游重置时刻做账号额度冷却，优先绝对时间 |
| 2 | 响应头中 5h 或 7d 窗口使用率 ≥ 100% | 采用已满窗口的重置时间，两个都满时优先较长窗口。缺重置时间时回退到对应窗口长度 |
| 3 | 仍能识别 usage_limit_reached，但无法判断窗口 | Free 回退 7 天，其余套餐含未知类型回退 5 小时 |
| 4 | 指定模型且错误文本明确表示模型容量不足 | 按账号和模型组合冷却，其他可用模型不受这个冷却直接影响 |
| 5 | 其余普通 429 | 按账号瞬时限流处理 |

[错误体识别](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L4196-L4215)支持多种嵌套路径。即便 HTTP 状态不是 429，明确的用量错误也可触发额度处理。**普通 HTTP 重试使用哪个预算仍取决于实际 HTTP 状态码。** 已建立的流若在内部收到 response.failed，[流内错误处理](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L2894-L2916)会重新分类，普通 Codex 模型不会把外层成功握手的旧用量头当成这次失败的证据。

### 2.1 瞬时限流

- [退避及并发合并](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/transient_rate_limit.go#L9-L112)依次使用 15、30、60、120、240、300 秒。上游明确给出更长的 Retry-After 时取较长值，瞬时分支最高 300 秒。
- 同一冻结窗口中多个在途请求一起报错，只推进一次。真实的新等待提示可以延长截止时间。后到的短限流不能覆盖已有额度或鉴权冷却。
- 该路径更新调度器和运行时冷却缓存，不专门写账号冷却到主库，也不主动触发用量探测。到点更新本地索引。[退避归零条件](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/transient_rate_limit.go#L188-L199)是冷却已结束、距离最近限流至少 5 分钟且再观察到请求成功。一次立即成功通常还不够。

### 2.2 模型容量不足

[默认策略](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/database/model_cooldown_settings.go#L10-L19)及[默认开关](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/database/model_cooldown_settings.go#L67-L77)给 OAuth 设置自适应 300 秒。[退避计算](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L10993-L11065)在连击有效时翻倍，典型为 5、10、20、30 分钟，最高 30 分钟。成功清除模型冷却，超过连击时限也可归零。中转账号默认关闭这种持久模型冷却，账号级配置还可覆盖全局策略。套餐不支持模型的 400 另有独立路径，不能据此给整号定性。

### 2.3 额度耗尽与恢复

[HTTP 用量头同步](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L9689-L9855)、流内用量事件和后台 WHAM 用量查询都会更新窗口。即使没有报错，下一次新请求也可能因为最新快照而不再选该账号。

- [新请求的窗口判断](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L2087-L2136)会检查未重置的周窗口、符合套餐条件的 5 小时窗口以及 Free 的耗尽快照。Free 的 7 天使用率仍为 100% 时，即使旧重置时间已过，也可能还需新用量观察来更新快照。
- [自动暂停](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L1836-L1911)优先用账号阈值，其次用所属组中最小的正阈值，再回退到全局。默认阈值为 0。若设 95% 且使用默认 5 个百分点保护区、并发上限 1，则 90% 至不足 95% 时会先减并发，达到 95% 时暂停。可用积分且账号明确配置积分计费时存在单独规则。
- [常规 Responses 额度冷却](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L10847-L10866)首次进入会异步触发用量查询，[付费 5 小时专项路径](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/premium_rate_limit.go#L301-L355)将用量置为 100% 并保存重置时间。[持久化逻辑](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/usage_cooldown_persist.go#L15-L74)同步数据库和缓存。
- [后台定时器](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L6957-L7037)盯住最近的窗口重置或冷却边界。[探测结果处理](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/admin/usage_probe.go#L460-L506)在通常配置下允许完整的新窗口证明额度已恢复。空响应不解除冷却，更早启动的探针不能清除其后发生的新限流。启用以 Responses 为准的恢复配置后，WHAM 只更新元数据。
- [Spark 独立分支](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L9229-L9279)有独立的额度窗口。普通窗口用完不必然耗尽 Spark，瞬时账号冻结则两者都受影响。

## 3. 401、刷新失效与工作区停用

### 3.1 上游推理返回普通 401

[错误处理顺序](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L5924-L5941)先记失败并释放并发、解绑，再调用[鉴权冷却](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L9557-L9601)。默认普通 401 令 Disabled 生效并进入 unauthorized / banned。上层传入的 5 分钟会被[底层冷却策略](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L10937-L10959)覆盖。没有近 24 小时记录时为 6 小时，24 小时内再次发生为 24 小时。

冷却到期只代表有资格探测。[准入条件](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L3964-L3998)要求有可用令牌或可刷新的凭据，没有其他探针在运行，并且满足最小探测间隔。默认后台巡检约 2 分钟，恢复探针最小间隔 30 分钟，首次到期无需额外固定等待 30 分钟。懒加载和后台静默时间会影响自动探测。

[Codex 恢复探针](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh.go#L332-L464)可先刷新将过期的令牌，再用 WHAM 明确允许且未耗尽的响应，或允许回退时用 Responses 明确完成的响应进行确认。仅刷新成功不能自动解封。清除前还会核对账号身份、凭据版本、令牌、冷却时间、错误详情和当前额度。写库确认通过后，取消禁用，回到 ready，以 warm 为起点重新评分。

**用量查询的 401 另算。** [WHAM 鉴权判断](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/admin/usage_probe.go#L403-L431)把 token_revoked、token_invalidated 当成明确凭据失效，普通 WHAM 401 可能来自接口权限差异，有条件时交由 Responses 验证。

### 3.2 刷新失败

[永久失败分类](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/token.go#L402-L427)包括 invalid_grant、令牌撤销、失效、过期等。[刷新失败处理](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh.go#L124-L150)会先核实并发更新是否已提供新凭据。若刷新结果不确定，为避免重复使用已经轮换的凭据，可以直接进入 error。

[连续永久失败计数](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L11363-L11417)前两次走自适应 unauthorized 冷却，第三次转 error，停止常规恢复探测。成功刷新或手工清理冷却会重置计数。连续三次 HTTP 401 与连续三次永久刷新错误是不同事件。若凭据确实已撤销，应重新授权，清除显示状态无法修复上游凭据。

### 3.3 其他账号错误

- 普通 402 / 403 可以计入失败并尝试换号，单凭状态码不会写入长期余额不足冷却。
- 明确的 deactivated_workspace 触发[同工作区联动隔离](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/workspace_linked_error.go#L18-L88)，会将触发账号和符合条件的同空间账号标为 error。仅请求头覆盖到该工作区的个人账号不做无差别联动。
- 明确的 Agent runtime 已删除走固定 24 小时策略。
- missing_scope 在冷却函数里跳过常规封禁和自动清理，最终错误可以保留 401。不过[HTTP 401 分类](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L2450-L2464)及[失败上报](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L11650-L11672)可能已经先把健康层设为 banned。保留账号记录不保证马上可调度。这是静态调用顺序观察，尚未做运行时复现。

## 4. 本次请求会怎样结束

[HTTP 重试计数](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L3823-L3860)默认给 429 单独 1 次额外机会，普通可重试错误给 2 次。一次请求可以先在 A 遇到 429，在 B 遇到 401，再由 C 成功完成。若 A、B 连续返回普通 429，则通常到 B 为止，即便 C 可用。这个示例假定没有固定账号、内容策略拒绝、上下文迁移限制或持续重试。

- [本次请求排除集](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/retry_exclusions.go#L201-L224)默认把失败账号排除至本次请求结束。换号通常不等 A 的冷却到期。[重试等待](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L4025-L4062)在有限重试时用本地间隔，默认 0，持续重试才另考虑上游等待提示。
- [流式重试](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L3065-L3086)已向客户端写出正文、客户端取消或写入失败时不再透明重试。HTTP 200 后的失败需要检查流事件和内部用量日志。
- [有状态续接](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/quota_failover.go#L18-L98)在原账号只剩不超过 5 秒瞬时冷却且未被排除时，优先原地等待。其余情况检查历史是否可以重放、压缩上下文是否处于相同兼容范围。不能迁移时，短限流通常返回 429，长额度耗尽且依赖 previous_response_id 又无法重建时可返回 409。上下文后端故障保留 503。

### HTTP Responses 排查表

| 现象 | 优先检查 |
| --- | --- |
| 429，带秒级 Retry-After | 候选是否只剩瞬时冷却。若是上游裸 429 的最终转发，缺少提示时也可只给 1 秒，不能据此反推账号倒计时 |
| 429，提示用量窗口已达上限 | 选号阶段已发现合格候选受到额度或暂停阈值限制。另需区分 Key 自身限额 |
| 503 / account_pool_usage_limit_reached | 最后一次上游返回了明确用量错误，网关执行了错误改写。不能据此认定所有账号都已被尝试 |
| 503 / account_pool_unauthorized | 最后上游账号未授权。优先排查上游凭据和恢复状态 |
| 503 / account_pool_deactivated 或 account_pool_forbidden | 查看工作区停用及上游权限详情 |
| 503 / 调度超时或队列已满 | 看排队人数、并发占用和筛选条件。该路径可能先于额度汇总返回 |
| 409 / previous_response_not_found | 优先看上下文依赖、缓存和重放约束 |

对应[无合格候选时的分支](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L4651-L4726)、[最终上游错误改写](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L10078-L10165)、[队列错误出口](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/scheduler_queue_error.go#L158-L194)。Chat、Messages、WebSocket 及已经发出数据的 SSE 路径不保证完全一致。

## 5. 运维上容易混淆的实现细节

1. **冷却和清理。** [通常默认设置](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/docs/CONFIGURATION.md#L519-L526)关闭自动清理。打开 AutoCleanUnauthorized 后，普通 HTTP 401 分支会直接从运行时池移除账号，数据库调用 SetError 写入 deleted。[定时清理](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L7140-L7248)走单独的软删除逻辑，会跳过锁定账号、正在使用积分的账号，以及自动限流清理中的付费 5 小时限流账号。手工一键清理限流范围更广。定时满用量清理另看 7 天快照是否达到 100%。
2. **重启前后。** [初始化代码](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L4940-L4949)对 max_retries ≤ 0 回退到 2，而[运行时设置](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L9085-L9107)接受 0。若依赖禁用普通重试，重启后需核对实际生效值。429 专用配置保留 0。这个差异来自静态阅读。
3. **观测指标。** 先比对请求 ID、尝试序号、账号 ID、错误分类，再看 cooldown_reason、cooldown_until、5h / 7d 快照、健康层和可用并发。调度等待、拒绝及配置事件同步延迟见[调度指标](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/docs/CONFIGURATION.md#L368-L374)。

## 6. 其他上游的处理差异

| 渠道 | 特定分支 |
| --- | --- |
| [Responses 中转](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L9402-L9431) | 普通 429 采用独立模型策略，默认关闭持久冷却。仍会受到本次请求排除规则影响 |
| [Claude](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/claude_upstream.go#L1281-L1320) | 非 API Key 账号明确的 credits_required 按模型冷却 30 分钟 |
| [Grok](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/grok_upstream.go#L785-L816) | 免费额度耗尽记录快照，免费或未知套餐通常整号冷却 24 小时，明确付费且模型已知时可只隔离该模型 |
| [Antigravity](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/antigravity_quota.go#L636-L730) | 结构化 429 / 503 区分模型容量、配额与暂时限流，考虑上游给出的等待时长和共享模型标识 |
| [Kiro](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/kiro_upstream.go#L721-L761) | 401 可先尝试一次刷新，月度上限按重置日处理，账号暂停进入 error |
| [OpenCode](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/opencode_upstream.go#L568-L651) | 401 固定 30 分钟，频率、余额、Go 计划配额有不同分支 |

## 7. 可对照的回归用例

- [瞬时限流合并、恢复和配额优先级](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/transient_rate_limit_test.go#L26-L358)
- [401 自适应冷却](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/runtime_status_test.go#L83-L133)、[重启后继续验证授权](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_restart_test.go#L9-L131)
- [凭据永久失败转终态](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/permanent_refresh_failure_test.go#L17-L42)
- [重试预算拆分和额度错误改写](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler_test.go#L4024-L4204)
- [上下文续接、短等待和跨账号重放](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/quota_failover_test.go#L324-L505)

---

[← 项目架构与选型](./01-overview.md) · [返回目录](../README.md) · [Token 刷新机制 →](./03-token-refresh.md)
