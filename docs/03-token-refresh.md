# codex2api 的 Token 刷新与并发处理

> [目录](../README.md) · 源码分析 · 3/7

基于 [james-6-23/codex2api · c5f0b27](https://github.com/james-6-23/codex2api/tree/c5f0b276429130f336ab5c5765594893a8ef94ba)。本文沿原生 Codex OAuth 账号和普通 HTTP 推理请求追踪代码。AT 指模型请求使用的 Access Token，RT 指换发凭证的 Refresh Token。结论来自静态调用链和仓库测试断言，本次未运行 Go 测试或使用真实账号压测。

**判断并发行为，先看谁在等。** 业务请求可能继续使用已经读出的 AT，可能改选账号，也可能进入选号队列。真正发起换发的任务才会按 RT 串行。两份任务拿着同一份旧凭证，第一次换发成功并提交后，第二份通常读库复用。账号能否接收新流量还受 401、限流和额度状态控制。

## 1. 什么时间触发

| 入口 | 判断与动作 | 业务请求看到什么 |
|---|---|---|
| 服务启动 | [Init](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L6124-L6170) 加载数据库账号和调度索引。[后台定时器](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L6957-L7017) 等首个间隔到期 | 启动完成时，不能保证所有 AT 已续期 |
| 普通模式巡检 | [默认值](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/main.go#L109-L123) 为每 2 分钟检查一次，剩余有效期严格小于 5 分钟且有 RT 的合格账号进入[并发批次](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L12740-L12780)，每批最多同时处理 10 个 | 通常能在到期前完成。并发 10 只约束这个批次 |
| 惰性模式 | [默认不做 Codex 定时续期](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/docs/CONFIGURATION.md#L548)，可通过 `codex_oauth_keepalive_enabled` 单独开启。部分选号入口执行[按需检查](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L7593-L7633) | 发现将到期时投递异步任务，本轮先跳过，或向固定账号调用方报告正在刷新 |
| 导入或新增 | [预热路径](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/admin/handler.go#L717-L755) 对已有 AT 的账号一般触发用量探测，缺 AT 才排队换发。可跳过预热，[部分导入路径](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/admin/oauth.go#L537-L584) 还检查惰性模式 | 录入成功到可用可能有间隔。对仍缺 AT 且未判为永久失败的账号，[导入层](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/admin/handler.go#L767-L850) 另有每隔 2 分钟、最多追加 3 轮的重试 |
| 管理端单个或批量刷新 | [管理入口](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/admin/handler.go#L7204-L7304) 经 [RefreshSingle](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L12592-L12610) 发起强制刷新，无需等到 5 分钟内。刷新后可另做一次用量探测 | 跳过常规 AT 缓存短路，仍要拿锁和核对数据库 |
| 401 后恢复 | [冷却到期且符合条件](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L3964-L3998)才进入[专用探测](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh.go#L392-L464)。有 RT 且 AT 为空或不足 5 分钟时，先尝试刷新 | 即使换发成功，仍要等明确的授权恢复证据 |
| 管理端额度重置 | [重置操作的 401 分支](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/admin/reset_credits.go#L255-L268) 可强制刷新一次，沿用原幂等键重试 | 该特例仅针对这类管理请求 |

### 为什么到期前五分钟仍可能看到旧 AT

[到期判断](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L2240-L2244)比较的是本机时钟和账号的 `ExpiresAt`。假设 AT 在 12:00 到期，11:55:00 检查时恰好还剩 5 分钟，尚未命中，11:57:00 检查才命中。已过期和零时间也会进入这个时间条件。[后台资格判断](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh.go#L482-L550)还要看账号状态。

- 禁用、错误、健康层为 banned、缺 RT 的原生 Codex 账号通常不参加常规续期。正常手动暂停的账号也会跳过。
- 处在有效额度类冷却中的账号可以续期，包括 5 小时、7 天和部分 429 冷却。该分支允许额度引起的调度暂停，但不会放过已禁用账号。续期保留有效冷却。
- 定时器在本轮批次结束后重新计时。[静默时段](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/background_quiet_hours.go#L87-L96)、大量账号同时临期和上游慢响应都可能让换发晚于过期时间。正常启动调用的是 [StartBackgroundRefresh](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/main.go#L415-L433)，在该提交的生产调用链里没有找到启用 [RefreshScheduler](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/refresh_scheduler_integration.go#L160-L197) 的入口。

## 2. 十个模型请求同时到达

假设账号 A 的 AT 临近过期，账号 B 可用。以下情况相互独立，示例中的并发请求仍受账号容量、路由和会话约束。

| 场景 | A 发生什么 | 这批业务请求发生什么 |
|---|---|---|
| 普通模式，后台正在刷新 A | 旧 AT 在新凭证提交、发布之前仍可从内存读取 | 已读到旧 AT 的请求用原值发出。后续读到新值的请求才使用新 AT |
| 惰性模式，十次都进入同一 Store 的按需刷新判断 | 同一 DBID 有任务在执行时，其余触发者立即返回。异步任务结束后删除标记 | 本轮跳过 A，符合条件时改选 B。没有 B 时，可能等候可用账号或返回无候选 |
| 惰性模式，索引已直接命中 A | 可能绕过后面的按需检查 | 仍可能携带旧 AT，不能假设所有惰性请求都被拦住 |
| 多个在途请求都收到了普通 401 | A 被停止调度并记录鉴权失败，已经发出的请求仍可能陆续失败 | 允许重试并且尚未提交下游响应的请求各自重新选号。没有统一的同号重放队列 |

**依据与边界**

1. [普通调度凭据](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L624-L652)和[账号可用性判断](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L1562-L1599)对原生 Codex 要求 AT 非空，但没有统一校验到期时间。[请求执行器](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/executor.go#L738-L759)在读锁下复制 AT，释放读锁后构造请求。刷新完成不会改写已复制的值。
2. [索引优先顺序](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L7412-L7450)和[索引可用性判断](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/fast_scheduler.go#L939-L980)解释了快速命中的情况。[惰性扫描](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L7672-L7695)、[部分会话绑定路径](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L8344-L8378)和[指定账号检查](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/external_dispatch.go#L80-L87)各有判断。指定账号检查可返回 `credential_refreshing`。
3. [选号预算](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/retry_exclusions.go#L559-L567)通常为 30 秒，含查找和等待。客户端可提前取消。[legacy 无候选时可以直接返回](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L8698-L8711)，indexed 或 shadow 可以等待调度变化。等到的账号可能是 B，也可能是更新后的 A。
4. **只有 RT 的冷启动边界**。惰性模式的[可用数量](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L12680-L12690)采用[较宽的条件](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L7573-L7591)。标准扫描却会先通过 [dispatchableForPolicy](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/spark_usage.go#L126-L131) 检查 AT，再走按需刷新。因此全池只剩无 AT 的原生账号，若跳过导入预热又关闭定时续期，仅靠普通流量可能无法触发首次换发。这是对该路径的静态推断，不能推广到指定账号等其他入口。

## 3. 两个刷新任务撞在一起

假设两个实例共享数据库与 Redis，两个刷新任务均已读取旧的 AT₀ 和 RT₀。上游本次换发成功，返回了 AT₁ 和 RT₁。

| 时点 | 实例甲 | 实例乙 |
|---|---|---|
| T0 | 取 RT₀ 指纹的本地锁和缓存租约，重新核对数据库 | 尝试获取同一指纹的租约，等待或因调用方超时退出 |
| T1 | 数据库登记换发意图，记录关联账号的凭据版本，提交短事务 | 未拿到租约，尚未请求 OAuth |
| T2 | 携带 RT₀ 请求换发。得到 RT₁ 后继续持有旧锁，并在发布前锁住 RT₁ | 若仍在等待，不会与甲同时消费 RT₀ |
| T3 | 按旧 RT 与版本更新数据库，重载到内存，更新缓存与调度器，释放租约 | 获得 RT₀ 的租约后重读自己的账号行 |
| T4 | 后续请求可读取新凭证 | 发现凭证改变且新 AT 可用，释放旧租约、复用数据库结果。即使是强制刷新也可以在此返回 |

仓库的[并发测试](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh_test.go#L336-L407)让第一个模拟请求暂停，再启动第二个 Store 的强制刷新。断言两个任务均成功、OAuth 调用次数为 1、第二个 Store 已读到新 AT。默认共享测试缓存，设置 `CODEX2API_TEST_REDIS_ADDR` 后可改用两个独立 Redis 客户端。该断言针对两份相互重叠的刷新任务，不能推导出十个业务请求都成功。

### 每一层分别保护什么

| 层次 | 键与范围 | 作用 |
|---|---|---|
| [惰性任务去重](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L7615-L7633) | 单个 Store 内的账号 DBID | 用 `LoadOrStore` 避免重复启动异步任务。业务请求不在此等待结果 |
| [本地锁](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/oauth_refresh_lock.go#L266-L292) | 单个 Store 内，去除首尾空白后的 RT 的 SHA-256 指纹 | 容量为 1 的通道串行化相同 RT 的刷新。不同账号行共用 RT 也互斥。等待可被调用方取消 |
| [缓存租约](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/oauth_refresh_lock.go#L89-L161) | `oauth-refresh` 命名空间和同一 RT 指纹 | [Redis 通过 SETNX 和持有者校验](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/cache/redis.go#L325-L345)协调不同实例。各自的进程内缓存不提供跨进程等待。共享缓存取租约失败时中止本次换发 |
| [数据库记录](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/database/codex_refresh.go#L87-L134) | `codex_oauth_refresh_attempts` 表中的唯一 RT 指纹 | 发起 OAuth 前提交记录。若同一旧 RT 的先前结果还未确认，拒绝重复使用。共享数据库即使没有共享缓存仍有此保护，冲突时可能报错而非顺利等待复用 |
| [提交时版本检查](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/database/codex_refresh.go#L136-L203) | 旧 RT、账号 ID、`credential_generation` 和本次操作 ID | 只更新仍匹配的账号，管理员在途替换的凭据优先。提交回执丢失时，可按操作 ID 判断上次是否已经提交 |

[获得锁后的二次检查](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/oauth_refresh_lock.go#L344-L420)决定是否需要真正访问上游。[核心循环](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh.go#L22-L75)有三种情况。

- AT、RT 或会话凭据发生变化，更新后的 AT 非空且有效期未知或还剩超过 5 分钟，直接复用。若改变后仍不可用，重新按最新凭据取锁。最多经历 4 轮凭据检查。
- 凭据未变，普通刷新还会读按账号 ID 存储的 AT 缓存。缓存值必须非空、与内存 AT 一致，且内存有效期还剩超过 5 分钟，才会跳过。读共享缓存失败会中止。强制刷新跳过这个缓存判断。
- 新的强制任务如果一开始读到的就是新凭据，仍可再换一次。前一次明确失败或者新 AT 太短，也可能有后续换发。因此这里保证的是对同一 RT 的互斥和有条件复用，没有对所有触发次数作一次性承诺。

### 四个容易混淆的时限

| 时间 | 计时对象 |
|---|---|
| 30 秒 | 惰性异步刷新或管理端刷新的初始上下文。业务选号另外有自己的 30 秒预算 |
| 100 毫秒 / 5 分 5 秒 | 获取本地锁后，争用缓存租约时的轮询间隔和等待上限。调用方上下文可更早结束，本地锁排队本身依赖调用方上下文 |
| 4 分钟 | 自获得租约起计算的持有时限。换发前仍检查取消，进入换发与保存阶段后切换到独立上下文，避免客户端断开导致已轮换的新 RT 丢失 |
| 5 分钟 | 缓存租约有效期，正常完成时提前释放。到期不会自动清掉数据库里结果未确认的旧 RT 记录 |

见[租约常量和上下文](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/oauth_refresh_lock.go#L14-L65)、[进入换发阶段](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh.go#L76-L103)和[释放逻辑](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/oauth_refresh_lock.go#L317-L342)。

## 4. 换发后的状态怎样发布

1. [刷新请求](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/token.go#L54-L69)使用 OAuth 的 `refresh_token` 授权方式。[原因字段](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_oauth_identity.go#L18-L30)区分主动到期续期和强制刷新。响应按 [expires_in](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/token.go#L114-L144) 计算到期时间，值缺失或非正时按 3600 秒计算，未返回新 RT 时保留原 RT。
2. [数据库提交](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/database/codex_refresh.go#L175-L198)覆盖仍匹配的同 RT 原生账号行，含未加载进运行时的禁用行。写入新凭据不会把禁用行重新启用。凭据版本冲突的行跳过，仍存在未解决的同 RT 行时保留保护记录。
3. [发布路径](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh.go#L152-L214)先保存，再读库更新当前实例。其他实例通过[调度变更事件](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/scheduler_outbox_consumer.go#L317-L364)异步重载，内存视图可能存在短暂差异。正在等锁的刷新任务还会自行查库。
4. [刷新收尾](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh.go#L302-L355)清零运行时永久失败计数、更新评分和索引。AT 剩余超过 5 分钟才写缓存，缓存 TTL 为剩余时间减 5 分钟。写缓存失败只记日志，已提交的数据库结果仍然有效。**缓存到期不会主动触发 OAuth**。

## 5. 失败与恢复

| 情况 | 代码行为 |
|---|---|
| 连接建立失败、明确可重试的上游错误 | [单轮 OAuth](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/token.go#L174-L198) 总共最多 [3 次](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/token.go#L21-L27)，含第一次，追加尝试前依次等待 1 秒和 2 秒 |
| RT 明确失效 | [分类](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/token.go#L402-L429)识别 `invalid_grant`、RT 过期、撤销或已重用等，停止该轮 RT 重试。如果有 Session Token 可先尝试临时续期 |
| Session Token 临时续期 | [回退逻辑](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh.go#L108-L150)在 RT 缺失或失败且结果并非未知时可走会话刷新。成功后保留原 RT 和提醒重新授权的警告。只有 Session Token、没有 RT 时，不进入 RT 指纹锁和换发记录流程，也不参加原生 Codex 常规 RT 巡检 |
| 最终错误仍被判为永久失败 | 先重查是否有并发替换的新凭据可用。否则[同一运行时账号连续失败](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L11363-L11392)前两次进入 unauthorized 冷却，第 3 次转 error 并退出正常恢复探测。计数针对多轮刷新结果，和单轮 OAuth 的重试上限各自独立 |
| 请求可能已经送达，响应却无法确认 | [非拨号类传输错误、读取失败、成功响应损坏或缺少 AT](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/token.go#L95-L128)等会被标记为结果未知。停止重试，也不走 Session 回退。账号标为 error，[保留数据库保护记录](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/database/codex_refresh.go#L205-L234)，防止重启后再次消费旧 RT |
| 上游成功，数据库临时失败 | [仅重试保存](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh.go#L156-L189)，共最多 4 次，间隔 100、200、400 毫秒。持续失败会报错，不把尚未提交的新凭据发布到内存。若拿不到新 RT 租约也会保留保护记录 |

### 业务 401 的时间线

[Responses 失败处理](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L5871-L5941)在普通原生 Codex 鉴权失败后记录失败、释放账号、解除绑定并做请求级排除。仍有[通用重试预算](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L3823-L3859)且响应尚可重试时，重新选择合格账号。默认[额外重试 2 次](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L4937-L4948)。这笔预算与 OAuth 的三次尝试分开计算。

[401 分支](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L9557-L9579)会迅速置位禁用标志。默认未开启自动清理时，[实际冷却](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L10936-L10958)首次为 6 小时，距上次不足 24 小时再次记录则为 24 小时。处理器传入的 5 分钟会被覆盖。开启自动清理可以直接移出账号，`missing_scope` 有单独的保留分支。

**并发风险推断**。已经使用旧 AT 发出的请求，可能在刷新提交后才返回 401。在普通 401 处理点没有看到按请求所用 AT 版本丢弃旧失败的检查。若同一账号多个在途 401 分别进入自适应冷却逻辑，后一个有可能把冷却推到 24 小时。这不代表每次并发过期都一定触发 24 小时冷却。

[恢复探测](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L12511-L12543)在冷却到期后按条件执行，批次并发为 2，默认同一账号两次恢复探测之间至少相隔 30 分钟，首次符合条件时无需再固定等 30 分钟。[惰性模式会跳过这类后台恢复](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L12189-L12206)。即使单独开启 Codex OAuth 定时续期，也没有随之开启这条恢复链。

[明确的 WHAM 授权结果](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/admin/usage_probe.go#L458-L472)，或者允许回退时 [Responses 的成功完成事件](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/admin/usage_probe.go#L580-L599)，才能给这次探测提供成功证据。[清除冷却前](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh.go#L392-L464)还会核对 AT、凭据版本、原冷却、错误说明和当前额度。单独刷新 AT 成功不足以解除 401，也不能重置 5 小时或 7 天用量窗口。

## 6. 线上排查顺序

| 观察到的现象 | 优先核对 |
|---|---|
| 服务重启后一批请求 401 | 先比对 `expires_at`、启动时间、首轮巡检时间和实际发出请求的时间，检查是否仍在静默时段 |
| 开启惰性模式后仍有过期 AT 发出 | 查看是否先命中索引、是否走会话槽位复用、是否开启 Codex OAuth 定时续期 |
| 只有 RT 的账号长期无流量 | 检查导入是否跳过预热、是否得到首次 AT，以及普通扫描是否在刷新判断前过滤该账号 |
| 看到刷新成功但账号仍不可用 | 比对 `codex_last_refresh_at`、`codex_refresh_error`、`cooldown_reason`、额度窗口、健康层与最近一次恢复探测 |
| 日志提示上一次换发结果未确认 | 核对数据库提交与凭据版本，必要时通过重新授权导入新的凭据。租约到期或重启进程都无法证明旧 RT 仍可用 |

排查时仅记录账号 ID、时间、状态和版本，避免输出 AT、RT、Session Token 原文。

## 7. 可复核的测试

- [并发强刷共享一次换发](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh_test.go#L336-L407)，[取消调用方后仍保存结果](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh_test.go#L112-L147)。
- [保存失败后重启仍保护旧 RT](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh_test.go#L148-L185)，[重试持久化不重复 OAuth](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh_test.go#L186-L220)。
- [更新禁用的关联账号并尊重管理员替换](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh_test.go#L221-L266)，[结果未知与明确过期的差异](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh_test.go#L267-L295)。
- [保留既有和换发期间新增的额度冷却](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh_test.go#L52-L111)，[惰性模式定时续期需要显式开启](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh_test.go#L441-L460)。

[提供方分流](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L12785-L12812)是分析范围的边界。Claude OAuth、Grok、Kiro 和 Antigravity 都有独立实现。例如 [Claude Messages](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler_anthropic.go#L1287-L1302) 和 [Kiro](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/kiro_upstream.go#L719-L740) 有收到 401 后尝试刷新再重试同一账号的逻辑，原生 Codex 普通推理路径不能套用该结论。

---

[← 账号池调度与故障恢复](./02-account-scheduling.md) · [返回目录](../README.md) · [多账号分流与智能配速 →](./04-smart-pacing.md)
