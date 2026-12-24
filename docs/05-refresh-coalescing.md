# codex2api 并发过期时合并刷新与同账号重试

> [目录](../README.md) · 改造方案 · 5/7

设计基线为 [james-6-23/codex2api · c5f0b27](https://github.com/james-6-23/codex2api/tree/c5f0b276429130f336ab5c5765594893a8ef94ba)。首版针对原生 Codex OAuth、上游走 HTTP 的普通 Responses 和 Chat 请求，包含流式请求在收到 HTTP 响应头、尚未向下游提交时的 401。本文件是改造建议，示例中的新接口和类型为 Go 伪代码。未修改项目，未运行 Go 集成测试。

## 1. 先定义验收条件

同一个账号的 N 个请求携带同代旧 AT。合并的对象是 OAuth 换发，业务请求的正文、结果、取消信号、用量记录仍各自独立。以下假设所有请求均已获得并发准入，没有其他错误、上游换发一次成功，且普通换号重试关闭。

| 场景 | OAuth 请求数 | 旧 AT 调模型 | 新 AT 调模型 | 预期行为 |
|---|---:|---:|---:|---|
| 发出前已知 AT 过期 | 1 | 0 | N | 等待同一次刷新，各自首次发送 |
| 所有请求发出后才被明确告知 AT 过期 | 1 | N | N | 原账号各重放一次 |
| 最后一个旧 401 在刷新结束后才到 | 共 1 | N | N | 最后一个直接使用已换好的 AT |
| 所有旧请求收到 401，首个等待者中途取消 | 1 | N | N−1 | 刷新继续，已取消者不重放 |
| 所有旧请求收到 401，换发明确失败且无备用凭据 | 1 | N | 0 | 共享失败，同一批不重复处罚 |
| 所有重放仍然 401 | 1 | N | N | 每个请求到此停止同号重放，新凭据的鉴权失败只登记一次 |

这里有两个需要区分的指标。

- **一次逻辑刷新**。默认保留 [RefreshWithRetry](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/token.go#L174-L198)，一次任务内遇到可重试错误仍可能发生最多 3 次 OAuth 请求。要验收“HTTP 层只发一次”，把最大尝试数做成共享换发任务的参数，设为 1，并让可能先获得执行权的定时、惰性与强制入口也执行同一策略。若要求所有认证网络调用总共只发一次，还要明确关闭本轮 Session 回退。
- **同一代、同一轮失败**。成功换发由持久化版本和 AT 值识别。明确的临时失败不会更换代次，需另存本轮失败结果与下一次允许尝试的时刻。截止后由新流量开启下一轮。请求结果未知时沿用持久化保护，不能靠短超时自动解除。外部 OAuth 与本地数据库之间无法依靠进程锁提供崩溃情况下的严格恰好一次交付。

## 2. 现有逻辑要改在哪里

| 代码入口 | 建议改动 |
|---|---|
| [原生 Responses 发送](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L5744-L5779)、[错误处理](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L5871-L5941) | 在最终失败记账之前，接入同账号重试函数。第 4989 行附近属于前面的中转分支 |
| [原生 Chat 发送](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L8066-L8077)、[错误处理](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L8169-L8220) | 使用同一个函数，保留其他提供方的专属逻辑 |
| [HTTP 执行器](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/executor.go#L738-L759)、[send 闭包](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/executor.go#L829-L911) | 显式传入每次实际使用的凭据快照。直接再次调用现有 `send()` 仍会发送捕获的旧 AT |
| [请求头构造](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/executor.go#L1371-L1397)、[工作空间与自定义头](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/executor.go#L1430-L1444) | AT 与有效工作空间从同一快照取值。最终发出前确认自定义头未将认证改为其他凭据 |
| [刷新主流程](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh.go#L22-L103) | 增加以旧凭据为条件的刷新入口。拿锁后核对本次实际被拒的凭据，保留原来的锁和换发记录 |
| [惰性扫描](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L7593-L7695)、[会话绑定](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L8344-L8391)、[固定账号](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/external_dispatch.go#L44-L105) | 让符合条件的账号可以进入统一发送前检查。不要在持锁的全池遍历中同步换发 |
| [失败处理](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L11650-L11672)、[401 冷却与自动清理](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L9557-L9579) | 首个可恢复 401 暂不产生账号级副作用。最终失败按实际发出的凭据版本有条件地落状态 |

建议新增 `auth/codex_refresh_wait.go` 管理等待和凭据比较，新增 `proxy/codex_auth_retry.go` 管理业务重放。让生产 Handler 显式启用，避免管理探针和恢复验证也自动进入重放。

## 3. 从实际发出的请求保留旧凭据快照

```go
// 伪代码。只在进程内短暂使用。避免日志输出整个对象。
type SentCredential struct {
    AccountID  int64     // 数据库主键
    Generation int64     // CredentialGeneration
    ATDigest   [32]byte
    RTDigest   [32]byte
    Principal  string    // 可验证的授权主体标识
    Workspace  string    // 最终有效的工作空间
    ExpiresAt  time.Time
}

type OutboundCredential struct {
    Stamp SentCredential
    Bearer string // 仅供出站构造，不能写入错误、缓存键或指标
}
```

在 auth 包内实现快照方法，短暂持有一次账号读锁，同时读取版本、AT、RT、过期时间、身份和工作空间，参考 [CodexOAuthCredentials](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L835-L849)。本地比较用摘要，锁沿用现有 RT 指纹。上游类型、授权主体和工作空间必须能够确认，身份不明时不应把旧请求发送到可能已被替换的身份。每次 send 保留自己的 Stamp，生成请求头时用与之配套的 Bearer。

**为什么需要实际发送快照**。请求 C 在版本 7 时发出，A 已经完成了 7 → 8 的刷新，C 的 401 才到。此时 `singleflight` 可能已经清理了已完成的任务。如果 C 这时调用 [RefreshSingle](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L12592-L12610)，函数会重新读取版本 8，再强刷出版本 9。C 必须带版本 7 的快照进入判断。拿锁前可以在内存快速识别，拿锁后还必须核对持久化状态。

比较顺序建议如下。

1. 账号已移除、管理员禁用、身份或工作空间变更、API Key 失去授权时，终止同号重放。仅数据库主键相同不足以证明身份相同。
2. 相同身份已经有可用的不同 AT，直接采用。若版本发生变化但 AT 仍为被拒的值，不能把版本增长视为换发成功。凭据被替换且无法证实可用时返回有类型的凭据变更错误。
3. 当前仍是原始版本和原始 AT，先查共享失败记录，再进入合并刷新。当上游明确拒绝了 AT，不能因缓存中的该值尚有很长有效期而返回成功。
4. [原有锁后检查](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/oauth_refresh_lock.go#L344-L420)对常规续期有帮助，但不会单独把版本变化识别为 Token 变化。保留原始快照，专门比较新旧版本、AT 摘要、RT 摘要及身份。持锁后的数据库读取出现异常时不要使用未经验证的旧数据强刷。

后台“还剩 5 分钟就尝试续期”与请求“可以用来重放”是不同判断。建议维持 [5 分钟的后台提前量](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh.go#L538-L550)，前台只为已经过期、即将过期到没有安全余量或已被明确拒绝的 AT 阻塞。可先用 30 秒作安全余量，再按实际延迟和时钟偏差调整。无到期时间的旧数据需明确兼容策略，切勿把同一枚已被拒 AT 再发一次。

## 4. 让刷新任务可以被等待

### 4.1 进程内共享结果

仓库已经在 [API Key 认证缓存](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/apikey_auth_cache.go#L35-L43) 使用 `singleflight.Group.DoChan`，依赖见 [go.mod](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/go.mod#L25)。可以直接用相同模式，每个 Store 一个 Group。下面选用“账号 ID + 旧版本 + 旧 AT 摘要”作为本地等待键，在同一账号内合并，RT 跨账号互斥仍交给下一层。也可用 RT 指纹做本地合并键，但返回值必须按各账号分别复核，避免把某个工作空间的选择逻辑传播给其他账号。

```go
// 伪代码。Store 增加 codexFlights singleflight.Group。
// 调用方先确认需要换发，所有进入该任务的调用者都要求旧 AT 被替换。
func (s *Store) WaitForFreshCodex(ctx context.Context, old SentCredential) (OutboundCredential, error) {
    if err := ctx.Err(); err != nil { return empty, err }
    if next, done, err := s.checkCurrent(old); done || err != nil {
        return next, err
    }
    ch := s.codexFlights.DoChan(flightKey(old), func() (any, error) {
        finished := make(chan error, 1)
        ok := s.startDBBackgroundTask(func(parent context.Context) {
            work, cancel := context.WithTimeout(parent, refreshStartBudget)
            defer cancel()
            finished <- s.refreshCodexIfStillCurrent(work, old)
        })
        if !ok { return nil, ErrStoreClosing }
        return nil, <-finished
    })
    select {
    case <-ctx.Done():
        return empty, ctx.Err()
    case r := <-ch:
        if err := ctx.Err(); err != nil { return empty, err }
        if r.Err != nil { return empty, r.Err }
        return s.validatedReplacement(old)
    }
}
```

- `checkCurrent` 可以复用已经发布到本实例的有效新凭据。成功后 `validatedReplacement` 重新按本账号取快照，确认 AT 已变化、有效且账号仍合规。通常由领导任务从数据库重载一次并发布，等待者读本地快照即可，避免 N 个请求一起查询数据库。
- 同一请求等待时监听客户端取消、原上游尝试的超时和额外等待上限。可从 10 秒开始压测，取与请求剩余预算的较小值。不要把 `singleflight.Do` 放进不可取消的阻塞路径。单个请求退出时不要调用 `Forget` 或删除尚未结束的任务。
- 共享工作使用 [startDBBackgroundTask](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L7127-L7136) 管理生命周期。首个请求已退出时其他请求仍可收到结果。不要把第一个请求的 Gin 对象、响应写入器、计费上下文传给共享任务。已进入 RT 换发与持久化的操作保留 [CriticalContext](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/oauth_refresh_lock.go#L53-L65)。
- 只有领导任务执行刷新，不得在已持有 RT 租约时递归调用再次取锁的 `RefreshSingle`。建议将原函数拆成统一的“检查旧凭据 → 获取租约 → 再检查 → 换发并提交”流程。定时、惰性和手工入口在确认确需换发后使用同一流程。非强制入口的正常缓存短路应放在加入“必须更换旧 AT”的共享任务之前，或者唤醒后重新校验，不能让空操作被当作成功更换。
- 只有 AT、没有 RT 或其他可用续期凭据的账号，允许复用已更新且身份匹配的 AT，但不能凭空换发。仅有 Session Token 的账号没有现成 RT 租约，首版保留原逻辑，若需要跨实例合并要另设账号级协调。

### 4.2 现有跨实例保护需要保留

[本地 RT 锁与缓存租约](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/oauth_refresh_lock.go#L89-L161)负责相同 RT 的串行化。使用共享 Redis 的实例争用相同的指纹租约，普通进程内缓存不能让其他进程等待。

1. `refreshCodexIfStillCurrent` 先确认当前 RT 与预期一致，再取现有 RT 租约。取锁后重读数据库的账号行，按第 3 节核对原始快照。新凭据已经可用就发布并返回。如果锁住的 RT 与接下来准备消费的 RT 不一致，停止或重走凭据核验，禁止在旧锁下消费新 RT。
2. 没有可复用结果时，才执行 [BeginCodexRefresh](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/database/codex_refresh.go#L87-L134)。继续使用 [原有换发、Session 回退、新 RT 加锁及落库流程](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh.go#L93-L214)。写数据库失败只重试保存。保留 [FinishCodexRefresh](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/database/codex_refresh.go#L136-L203) 的版本条件更新和关联账号处理。
3. 等待者只能在凭据已提交并成功发布后收到成功。若另一实例已提交但本实例尚未加载，按账号重载后再返回。不要在拿到 OAuth 响应、数据库还未提交时广播。
4. [FailCodexRefresh](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/database/codex_refresh.go#L205-L234) 对明确失败会移除保护记录，且不递增凭据版本。第二个实例仅靠锁可能接着再刷。要让失败也共享，建议在同一失败事务内按相关账号、旧版本和旧 AT 摘要记录 `failure_class / retry_after / attempt_id`，后续持锁者先检查该记录。明确临时失败按短退避处理，永久失败遵循现有冷却，结果未知保持原始 RT 保护。换代后旧记录失效。
5. 共享缓存不可用、取锁超时或数据库不可达时停止本轮，返回临时错误。未确认上游是否已轮换 RT 时不可盲目重试。完整多实例语义以共享数据库、共享租约和所有实例均使用新逻辑为前提。

### 4.3 刷新进行中到达的新请求

如果本地有效期尚长而上游实际已经拒绝了 AT，只检查 `ExpiresAt` 会让晚到的新请求继续携带旧值。建议在每个账号记录一份仅针对该版本和摘要的“已拒绝”状态，首个可恢复 401 立即登记。发送前遇到同一状态就进入相同等待函数。发布新 AT 后按版本清除旧标记，失败则保留受控退避。不要用账号的 `Disabled` 或 `unauthorized` 表示正在刷新。

若要求另一实例连一次旧请求也不发，需要把拒绝状态同步到共享存储，并在发送前查询。异步变更通知存在延迟，允许极短的旧请求窗口可以省去每次出站的共享存储读取。即使存在该窗口，迟到的 401 也应能通过锁后核对复用最新凭据。

## 5. 在同一次准入中重放

若同时实施[双窗口预算](./06-dual-window-budget.md)，客户端请求与上游发送分别计数。重放沿用原逻辑请求 ID，每次物理发送使用独立尝试 ID，并重新检查订阅额度。等待刷新本身不消耗推理额度。

建议把判断放在 Handler 所在线程，抽取公共的 HTTP 发送函数。保留公开的 `ExecuteRequest` 接口供探针等调用，另给普通推理提供可指定凭据的内部入口。将当前 [send 闭包](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/executor.go#L829-L911) 变成 `send(snapshot)`。可以抽出已准备好的请求体、压缩数据和请求头模板供两个物理请求使用。每次都重建 HTTP Request 和新的 body reader，保留稳定的会话与请求 ID，不要递归执行整个 Handler。

```go
// 伪代码。state 由整个逻辑请求持有，外层重试时不会重置。
// send 在原 Handler 的 keepalive 包装内执行，返回后再检查下游是否已提交。
func runCodexHTTP(req RequestState, acc *Account, send SendFunc) Outcome {
    cred := acc.OutboundCredential()
    if mustWaitBeforeSend(cred) {
        var err error
        cred, err = req.awaitFresh(cred.Stamp)
        if err != nil { return authWaitFailure(err) }
        req.noteRenewal(acc.ID())
    }
    if err := req.checkAdmittedAccount(acc, cred); err != nil {
        return stopWithoutPenalty(err)
    }

    first := send(cred)
    if !canRecoverExpiredAT(first, req, cred) {
        return first
    }
    // canRecoverExpiredAT 有界读取错误体，保留给最终失败处理。
    // 已走过一次换发或重放的同一账号不继续循环。
    if !req.claimOneAuthReplay(acc.ID()) { return first }
    first.closeBody()
    next, err := req.awaitFresh(cred.Stamp)
    if err != nil { return authWaitFailure(err) }
    if err := req.checkReplayAllowed(acc, cred.Stamp, next); err != nil {
        return stopWithoutPenalty(err)
    }
    return send(next) // 带上 next.Stamp，由外层只处理最终结果
}
```

### 5.1 识别可恢复的 401

- 仅在普通原生 Codex OAuth，具备可用刷新凭据、请求体可重建、原请求没有取消、有剩余时间、尚未向下游提交输出时启用。旧 AT 已被替换的请求可先安全核对身份并复用已有新 AT。
- 优先识别明确的 AT 到期信号，或实际发出的 AT 本地已过期且没有相反的认证证据。按真实响应样本建立允许列表。仓库目前的 [classifyHTTPFailure](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L2450-L2456) 将所有 401 归为 unauthorized，不能据此断言 AT 到期。通用 `invalid_token` 也未必表示过期。
- 明确排除 [missing_scope](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L8949-L8965)、权限不足、账号被停用、凭据撤销、RT 无效、403、429、网络超时及不明结果。检查结构化的 scope 错误码本身，避免现有辅助函数对消息文字的依赖。
- [有界读取错误体](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/endpoint_keepalive.go#L10-L18)，关闭旧响应。非目标 401 返回已有的状态码、头部和错误体，避免上层二次读取空 body。可以在 Outcome 中传递已缓冲的错误，也可以重建只读错误体。读取失败时不猜测过期。

### 5.2 保持原会话、预算和取消语义

1. 选定账号以后，在有界等待期间保留这一次账号与 API Key scope 槽位。刷新走独立 OAuth 通道，不走模型选号，不需要再申请业务并发，不能持有账号互斥锁、数据库长事务或调度器锁等待。保留同一代理、会话、绑定及亲和保护信息。
2. 不在首个可恢复 401 后执行 `Release → Unbind → continue`。重新选号会改变目标并可能再次[累加调度次数](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L7275-L7300)。唤醒后复核权限、禁用、额度、路由和目标身份，但避免重跑会把自己当成额外请求的[并发上限判断](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/apikey_scope_budget.go#L638-L688)。不能用绕过原有并发限制的固定账号接口代替正常准入。
3. 保持原 [API Key 模型计费上下文和 requestID](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/apikey_model_requests.go#L89-L128)。物理发送可统计两次，逻辑请求只记一次。成功时沿用原会话保留和释放逻辑，请求退出、超时和终局失败都只释放一次。等待本身不额外消耗通用换号次数或 429 重试次数。
4. [上游上下文可能与客户端取消解耦](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/upstream_timeouts.go#L31-L41)。等待必须同时尊重原客户端上下文、首字超时和整体重试截止时间，重发前再查一次。不要重置整个超时预算。保留 [keepalive 的执行边界](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/continuous_retry_keepalive.go#L328-L367)，其中发送可能在独立 goroutine 运行，不在该 goroutine 内并发访问 Gin Writer。
5. 每个逻辑请求对同一账号最多使用一次鉴权恢复机会，包含已经等待换发后使用新 AT 首发的情形。若重发返回 429，按原限流逻辑执行。若仍 401，按最终 AT 记录真实拒绝。若外层仍允许换号，该预算单独计算，固定账号请求不能偷偷切换目标。

### 5.3 失败处理要先区分“原始 401”和“最终结果”

以下操作应当延迟到确定需要走最终失败处理之后，包括记录持续重试的最终错误、标记固定账号失败、`ReportRequestFailure`、解绑、排除、`applyCooldownForModel` 和自动清理。只把刷新调用插在 `applyCooldownForModel` 前仍然太晚，[ReportRequestFailure](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L11664-L11672) 已经能将健康层压到 banned。

| 结果 | 账号层处置 | 当前请求 |
|---|---|---|
| 重放成功 | 不记录旧 AT 的鉴权处罚 | 透传各自的真实成功响应 |
| 等待者取消或超过时间预算 | 不追加未授权、删除或传输失败处罚 | 取消者退出，超时者按请求预算结束或进入允许的后续路由 |
| OAuth 明确失效、结果不确定、保存失败 | 只由共享刷新任务沿用[现有错误处理](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh.go#L124-L189)一次 | 返回有类型的刷新错误，不把原始 401 再送入账号处罚分支 |
| 刷新后仍被拒绝 | 对当前新凭据原子地登记一次失败 | 按固定账号规则、普通换号预算和下游提交状态处理 |
| 更新过程中身份发生改变 | 拒绝用不同身份重放，过时错误不处罚新账号 | 终止同号恢复 |

建议新增 `RecordCodexUnauthorizedIfCurrent(sent, incident)`。在一次受保护的写入里核对数据库账号 ID、当前版本、AT 和目标身份，以及该批拒绝是否已经处理。可参考[当前解除 401 的条件事务](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/database/codex_refresh.go#L272-L306)和[内存一致性保护](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh.go#L425-L463)。可将同一凭据、同一次拒绝事件的处置 ID 持久化，恢复成功或换代后重置，避免永久吞掉日后真正独立的 401。

只有条件写入成功的一次才执行账号级失败指标、6/24 小时自适应冷却或自动清理。内存和共享冷却缓存也必须校验所属版本或按已提交的当前状态更新。仅先调用 getter 比较，再无条件写冷却，在两步之间仍可能发生刷新。每个业务请求仍独立记录自己的最终结果。

## 6. 防止调度入口绕过等待

- **快速索引、普通扫描、会话绑定**。索引命中会在[惰性扫描之前返回](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L7412-L7450)。强制检查必须放在所有已选中原生 HTTP 账号的最后发送入口。新的等待策略启用时，对已有 AT 的合格原生账号，调整惰性扫描、[绑定会话](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L8371-L8378)中原有的异步刷新后直接跳过逻辑，让最终入选者可以参与等待。保留其他账号类型的原行为及提前预热。
- **仅有 RT 的冷账号**。标准扫描在[触发惰性刷新之前](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L7672-L7695)会检查可调度性，缺 AT 的账号可能进不到发送层。在无现成候选时，先按原授权、路由、额度和代理策略挑一个允许预热的候选，在锁外完成一次共享换发，再用剩余的[选号预算](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/retry_exclusions.go#L559-L567)重新准入。不要放宽全局 `IsAvailable`，避免把没有 AT 的账号直接交给其他执行器。
- **外部固定账号**。[当前固定账号路径](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/external_dispatch.go#L44-L105)可返回 `credential_refreshing`。在得到此结果时按原 ID 加入已有任务，完成后重新校验原固定账号和权限。在准入前没获得槽位，此处不能多释放一次。
- **流式与 WebSocket**。首版仅重放明确 HTTP 401 且尚未提交下游的请求。已经写出模型内容、工具调用已被接受、200 响应流内的失败、传输断开等均不自动重放。若将来支持仅写了保活注释的情况，需单独验证协议和写入状态。WS [提前分流](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/executor.go#L705-L723)，[握手连接池](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/wsrelay/client_identity.go#L11-L35)需要按代次隔离或停用旧连接，并判断上游是否已经接收该轮输入。[Compact](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/executor.go#L1211-L1307) 也有独立执行器。两者不能宣称已由普通 HTTP 修改覆盖。

## 7. 自动化验证与上线顺序

先为现有逻辑补一个会失败的并发测试。使用 Go 的 `httptest.Server`，模拟 OAuth 与模型两条上游路径。将账号并发上限调到允许 N 个请求同时入场，在旧 AT 模型请求全部到达后再一起返回 401，用通道暂停第一次 OAuth 的应答。等候其余请求加入后释放，避免靠固定 sleep 猜测并发顺序。

1. 成功路径以 N=20 验证总计 1 次 OAuth、20 次旧 AT、20 次新 AT。每个业务请求携带不同的请求标识，让模型服务回显，断言没有把某一份模型结果广播给其他人。检查没有提前进入 banned、冷却、删除或解绑。
2. 延迟一个旧请求的 401，直到第一次换发结束、等待组已经清理。让新 RT 与旧 RT 相同或不同各跑一轮。断言不出现第二次换发。再测返回与被拒 AT 完全相同的值，必须停止循环。
3. 首个发起者取消、任意等待者取消、等待超时、Store 停止接收任务和最后一个等待者退出时，断言没有卡住或泄漏，已取消的请求不会重发。
4. 用两个 Store 共享数据库与独立 Redis 客户端，覆盖同一 RT 的不同账号、同一账号跨实例、定时任务先行、明确失败、响应不确定、提交中断与重启。对明确临时失败分别测试默认重试和单次网络调用配置。
5. 重放仍 401 时只登记一次同代拒绝。后续若返回 429 或账号在等待时被禁用、被替换、额度耗尽，则应遵从最新状态。验证每次准入只归还一次、请求 ID 不变、模型额度不重复计费。
6. 分别跑普通、索引、惰性、会话绑定、固定账号以及 scope 并发上限为 1 的情况。让已提交的 SSE、工具调用、非过期 401、Agent Identity、其他提供方进入负例测试，断言不误重放。

可扩展[双 Store 强制刷新测试](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh_test.go#L336-L407)、[取消及持久化失败测试](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/codex_refresh_test.go#L112-L220)和[计费去重测试](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/apikey_model_requests_test.go#L138-L174)。实现后先运行相关用例，再用 `go test -race ./auth ./proxy ./database` 检查竞态，满足仓库的 Go 版本、数据库和 Redis 测试前提后执行。

上线建议先启用原生 HTTP 的过期预检，再逐步开启可恢复 401 重放。观察共享任务数、等待者数、OAuth 实际调用数、等待耗时、旧 401 复用数、重放成功和最终鉴权失败。避免将 Token、Token 摘要、用户正文或高基数账号标识作为指标标签。

---

[← 多账号分流与智能配速](./04-smart-pacing.md) · [返回目录](../README.md) · [双窗口动态配速 →](./06-dual-window-budget.md)
