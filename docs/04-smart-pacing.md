# codex2api 的多账号分配、智能配速与额度保护

> [目录](../README.md) · 源码分析 · 4/7

源码基线为 [james-6-23/codex2api · c5f0b27](https://github.com/james-6-23/codex2api/tree/c5f0b276429130f336ab5c5765594893a8ef94ba)。下文针对原生 Codex 订阅账号、标准调度，假设这些账号各有独立的上游额度。真实配置取决于运行实例、账号和分组。本文是静态审阅与离线算法复算，未启动网关、执行 Go 测试或调用订阅账号。

**多个账号接入后，可能一个号承担大部分请求，也可能多个号分摊。** 项目有会话绑定、候选排序和并发限制，各自控制不同的决策。默认没有按几个订阅号的剩余周期预算比例分配流量。即使每个账号分到相同数量的会话，消耗的额度也可能相差很大。

## 1. 为什么低并发时会集中在一个账号

[引擎读取](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L4982-L4994)先看环境和数据库，未配置引擎且旧版快速调度关闭时[回退 legacy](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/database/postgres.go#L2807-L2818)。[初始模式](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/database/postgres.go#L1518-L1520)为 round_robin，亲和模式 bounded，亲和散列关闭。上述为源码默认值，实际配置以运行实例为准。检查时先看管理端实际返回的 scheduler_engine，再看 scheduler_mode。

### 普通请求的决策顺序

1. 已有可用绑定时，[优先续用原账号](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L7920-L7996)。bounded 模式会检查健康与空闲时间，默认[空闲逃逸时间为 10 分钟](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L4282-L4297)。活跃会话不会为了平均消耗而定期换号。普通会话原账号容量满时，可以临时借用别的账号，同时保留原绑定。必须延续原账号的请求会受更严格限制。
2. 按 API Key、分组、模型、代理、凭据、配额、冷却和剩余并发筛选可用候选。外部固定账号不属于这里的普通选号流程。
3. [全表选号](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L7466-L7525)优先比较显式调度优先级，再看健康档位。若启用 reset_5h_first，再比较有效的 5 小时重置时间。随后优先选择 DispatchScore 较高、同分时占用较低的账号，完全平局时有随机分支。全表和[惰性兜底](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L7696-L7735)都没有为 remaining_quota、fill_first 实现与索引引擎相同的专门排序。
4. 索引模式也先遵守优先级和健康档，[再按模式选人](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/fast_scheduler.go#L535-L591)，常规路径用[最多 8 个候选比较实时占用](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/fast_scheduler.go#L613-L697)。不保证每次都遍历整个账号池。

假设三个 Plus 账号 A、B、C 同优先级、同健康档，调度分为 162、154、150，各自有 2 个空闲并发槽位。无绑定、未启用亲和散列，采用 legacy。三次先后到来的短请求若每次都等上一次完成，A 可连续获选。若三个请求同时执行，A 占满两个槽位后，第三个才会尝试 B。已有绑定、过滤条件和评分变化都可能改变结果。

[连续成功](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L1218-L1226)每次加 2 分，上限 12 分，累计请求次数大于 10 还有 20 分已验证加分。[成功后重算](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L11612-L11631)会让已经常用且稳定的账号更占优势。付费订阅号也不套用 [free 专属的长窗分段扣分](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L1239-L1250)。

### 索引模式下哪种目标更合适

| 目标 | 选项 | 典型效果与局限 |
|---|---|---|
| 多个独立请求分散处理 | indexed + round_robin | 常规选号用轮转起点和窗口内实际占用分散流量。健康桶排序也会参考长窗用量和分数 |
| 拉近多个账号的长窗已用比例 | indexed + remaining_quota | 无绑定且未启用亲和散列时，优先已用比例低的候选，可能连续选择当前用量最少的一个号 |
| 尽量集中使用已有消耗的账号 | indexed + fill_first | 普通候选偏向已用比例更高的账号，有意集中，仍受容量、层级、过滤和绑定限制 |
| 先用即将重置的短窗 | reset_5h_first | 选较早重置的合格账号，可能集中使用，既有会话不强制迁移 |
| 保持同一会话稳定，同时分散新会话 | indexed + bounded + session_affinity_spread | 新键在同层内选择散列起点，活跃会话继续复用。少量超长会话仍会造成偏斜 |

见[桶内排序](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/fast_scheduler.go#L172-L211)、[窗口比较](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/fast_scheduler.go#L620-L693)和[用量排序键](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/scheduling_usage_key.go#L23-L43)。原生 Codex 的用量排序键在这版读取 UsagePercent7d，未知时返回 0。它没有同时比较短窗，也没有把剩余时间放进这个排序键。比如 A 仅剩 8% 的 5 小时额度而长窗已用 10%，B 短窗还剩 80% 而长窗已用 30%，两者都有效且未触发暂停时，remaining_quota 仍可能选 A。

## 2. 亲和散列能把三个账号均分吗

[会话来源](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/executor.go#L1593-L1636)包括显式会话 ID、请求内容与稳定的回退种子等。不同请求可能产生同一亲和键。启用[亲和散列绑定](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/frontend/src/pages/Settings.tsx#L7068-L7072)只影响适用的新键首次绑定。关闭亲和或键为空时常规路径直接选号。普通 reset_5h_first 优先重置时间，会绕过新键散列。

- [legacy 的首次绑定](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L8104-L8167)按亲和键与账号 ID 计算候选值，在最高优先级与健康档的候选中取最大值。
- [indexed 的首次绑定](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L8072-L8094)计算亲和键的散列值，对当前候选段长度取余，作为[确定性扫描起点](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/fast_scheduler.go#L613-L627)。该路径比较窗口为 1，开启它会改变 remaining_quota 等模式的首选行为。
- [仓库测试](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/affinity_spread_test.go#L39-L63)以 10 个键验证至少用到两个账号，且单个账号不超过 7 个键。它没有要求严格均分。

### 可复核的离线小实验

只复算上述两个首次选择公式。亲和散列已开启，三个候选 ID 为 1、2、3，固定索引顺序为 1、2、3，均空闲、可用、同档同优先级。使用 `session-1::api-key:1` 至 `session-10000::api-key:1`，格式参考[项目代码](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L370-L376)。不包含占用变化、重排、失败、重试、复用及每个会话的实际推理量。

| 算法 | 账号 1 | 账号 2 | 账号 3 |
|---|---:|---:|---:|
| legacy 新键散列 | 5,001 | 2,499 | 2,500 |
| indexed 新键散列 | 3,387 | 3,317 | 3,296 |

在仓库根目录执行 `node simulations/affinity.cjs` 即可复现[会话分配实验](../simulations/affinity.cjs)。使用其他 ID 和键集时分布可变化。实验回答了“首选是否必然均分”，不能把这个比例当作生产消耗预测或默认关掉散列时的结果。

即便把每人 10 个会话严格分配给三个账号，假设 A 的会话平均需要 10 个相同成本单位、B 和 C 平均各需要 1 个，A 仍会承担约 83% 的成本。应观察每个账号的上游用量增量和重置时间，不能只看请求数或会话数。

## 3. 智能配速具体怎样计算

[默认配置](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/database/postgres.go#L1622-L1628)为关闭，配速并发下限 1，选择 5h 和 7d。下限允许 1～1000，窗口可选两者或其一，见[管理端校验](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/admin/handler.go#L11155-L11168)。[全局初始并发为 2](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/main.go#L103-L116)。[基础并发](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L1352-L1367)优先使用账号覆盖，其次分组覆盖，最后全局值。

### 配速比与最终并发

[smartPacingRatio](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L1685-L1721)只需要最近已观察到的用量、距重置时间和完整窗口时长。只对选中且有效的窗口计算。

```text
窗口配速比 = 剩余额度占比 ÷ 剩余时间占比
综合比例 r = min(1, 短窗配速比, 长窗配速比)
配速后的并发 = min(C, max(配速下限, ceil(C × r)))
```

这里 C 是经过健康层及 5 小时临界保护之后的并发上限。[健康层](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L1076-L1112)在无额外覆盖时，healthy 用原值，warm 减半向下取整且至少 1，risky 为 1，banned 为 0。“降级不降并发”可以让 warm 和 risky 保留基础并发。

[配速函数](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L1775-L1815)只能压低当前上限。到期时间未知、已经重置、用量无效时忽略该窗。已用到 100% 交由[额度门禁](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L2095-L2129)和自动暂停处理。若所有窗口都无有效信号，配速保持原并发。长窗名称虽然是 7d，但优先使用 Window7dSeconds，有实际月窗长度就按月窗算，未知才用 7 天。

| 5 小时余额、距重置 | 7 天余额、距重置 | 综合比例 | C=8 | C=2 |
|---|---|---:|---:|---:|
| 50%，4 小时 | 60%，84 小时 | 0.625 | 5 | 2 |
| 20%，2 小时 | 60%，84 小时 | 0.5 | 4 | 1 |
| 20%，1 小时 | 60%，84 小时 | 1 | 8 | 2 |
| 50%，2.5 小时 | 10%，84 小时 | 0.2 | 2 | 1 |
| 50%，2.5 小时 | 5%，100 小时 | 0.084 | 1 | 1 |

表中关闭提前暂停，配速下限为 1。实际剩余时间按评估当下计算，取整边界附近几秒的差异可能改变结果。[原有测试](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/smart_pacing_test.go#L100-L215)还覆盖下限约束、指定窗口、双窗口和月窗。

特别是原并发 2，只有 r ≤ 0.5 才会降至 1。原并发 1 完全没有继续下调的空间。一个请求结束后可以立即接下一个，持续的串行任务仍可能很快用掉剩余额度。

### 为什么并发降低时调度分仍会升高

[调度分与并发](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L1479-L1496)分别计算。配速比不直接参与 DispatchScore。

```text
调度分 = 健康评分 + 账号或套餐偏置
       + 短窗重置加分 + 长窗重置加分 + 订阅到期加分
       − 5 小时临界保护扣分
```

对满足资格的订阅账号，令 R 表示剩余百分数，如 20% 取 20，T 为距重置小时数。[窗口加分](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L1264-L1350)和[常量](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L524-L535)给出下列条件。

- 5 小时剩余不超过 4 小时，且 R > 5，短窗加分为 `25 × (1 − T/4) × min(R/50, 1)`。
- 长窗剩余不超过 72 小时，且 R > 5，长窗加分为 `80 × (1 − T/72) × (0.6 + 0.4 × min(R/70, 1))`。
- [订阅即将到期](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L1404-L1426)可再加 25 分或 60 分，这里看的是订阅结束时间，和配额重置是两件事。
- 以上仅对符合条件的账号生效，见[加分准入条件](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L1369-L1402)。窗口配速开关与这些加分分开控制。

例如短窗余额 20%、剩余 2 小时，长窗余额 60%、剩余 84 小时。原并发为 8 时配速将上限降至 4，但短窗仍加 5 分。如果当前每次只有 1 个请求，4 个并发槽位依旧充足，全表引擎仍可能一直选这个号。

### 什么时候重新计算

- [普通全表路径](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L1506-L1511)获取调度快照时重算。[快速路径](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/fast_scheduler.go#L930-L958)对有有效窗口观测的适用付费账号也会重算。时间变化能改变并发结果，无需等到定时任务才换算。
- 数据来自 [HTTP 响应头](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/handler.go#L9957-L9999)、[WebSocket 用量帧](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/codex_usage_frames.go#L21-L36)和 [WHAM 用量探测](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/proxy/usage_wham.go#L700-L735)。后台默认 2 分钟巡检、用量快照年龄参数 10 分钟，按[探测资格](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L3806-L3887)和[窗口边界](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L7006-L7024)触发，不能假设所有账号每两分钟都有新值。配速函数本身没有用快照年龄估算未上报消耗。
- 新上限约束普通后续分配，已发出的请求不会被撤销。[固定账号接口](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/external_dispatch.go#L36-L69)允许超过内部并发上限，[Spark](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/fast_scheduler.go#L883-L919)另有判断，不能假设所有路径都套用普通配速。
- [本地更新](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L9748-L9794)会将开关、配速下限和窗口传给账号。这个提交的[跨实例设置重载](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/scheduler_outbox_consumer.go#L782-L793)未包含这些参数，多实例应分别核对实际配置和并发。

## 4. 想延长账号可用时间，怎样配置

### 目标 A · 独立会话尽量分散

建议从 indexed、round_robin、bounded 和开启亲和散列开始。保持参与分摊的账号同优先级、同模型权限、合理的基础并发。一个长会话仍然倾向使用同一账号。固定绑定、特别高的优先级或只有一个满足条件的账号，都会妨碍均摊。

### 目标 B · 尽量拉平长周期已用百分比

改用 indexed + remaining_quota，关闭新键亲和散列，让普通新会话先按长窗已用比例比较。保留 bounded 可以维持对话稳定，活跃旧会话仍会偏向原号。该策略可能先集中消耗当前最空的账号，直至其他账号成为更合适的目标。不同套餐容量、短窗负担及重置时点不同，百分比接近也不意味着各号会同时用到重置。

### 两种方案均建议加上限保护

[设置页](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/frontend/src/pages/Settings.tsx#L4826-L4949)在 Codex 的额度与探测区域提供配速和全局自动暂停。下列是希望保留少量自用额度时的示例值，未改动实际配置。

```json
{
  "smart_pacing_enabled": true,
  "smart_pacing_windows": "5h,7d",
  "smart_pacing_min_concurrency": 1,
  "auto_pause_5h_threshold": 0.90,
  "auto_pause_7d_threshold": 0.85,
  "auto_pause_5h_guard_band_percent": 5,
  "auto_pause_5h_guard_concurrency": 1
}
```

[阈值](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L1743-L1773)填已用百分比，界面填 90 和 85，设置接口填 0.90 和 0.85。临界带使用百分点，接口仍填 5。按这一示例，5 小时已用 85% 时并发最多 1，88% 时另扣 30 分，达到 90% 暂停普通新分配。长窗达到 85% 也暂停。两窗任一命中即可。只有 5 小时有上述临界带和扣分。

[暂停判定](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L1817-L1856)可能受积分顶替影响。希望严格保留额度时，不要同时启用有余额即可顶替限流的配置，并核对[账号、分组与全局阈值覆盖顺序](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/auth/store.go#L1884-L1911)。在途请求和观测滞后仍可能超过设置值。现有配速以 100% 为目标，设置提前暂停不会自动把配速基准改成 85% 或 90%。

## 5. 需要更严格的周期控制时，建议怎样改

以下是扩展设计，仓库当前没有这套按速率控制的实现。

1. **把保留额度纳入目标。** 每窗可用余额为 `max(0, 暂停阈值 − 已用比例 − 在途预留)`，除以重置前剩余小时数，得到每小时可消耗的百分点。定期用上游新用量校对预留，避免重复扣减。
2. **把不同窗口换成可比单位。** 估计相同模型和任务类型在各窗口的每请求百分点成本。对每窗用每小时可消耗百分点除以每请求成本，得到请求数/小时，两个窗口取小值。不同额度池的短窗百分比和长窗百分比不能直接当作相同单位的绝对额度。
3. **同时调整选人和发送速率。** 用可持续请求速率为同档账号分配新流量，例如用加权轮询。要覆盖全表、索引候选和新会话路径，仅改 DispatchScore 不足以覆盖所有模式。每次发送前以令牌桶或下一次允许发送时间做准入。最低并发为 1 时仍可以拉开请求间隔。
4. **保留在途预算并处理全池不足。** 同一上游额度池的多个路由共享预算，多实例需要原子预留。用量观测过旧、任务成本差异过大时留出安全余量。全池持续到达速率超过可持续总量时，必须限制、延后或拒绝超量请求，单纯调权只能改变哪个账号先耗尽。

例如某号 5 小时已用 70%，距重置 2 小时，希望在 90% 停止。暂忽略在途预留，可用预算为 20 个百分点，即每小时 10 个百分点。若近期同类请求平均使用 0.5 个百分点，则短窗只支持平均每小时 20 个请求，即平均每 3 分钟一个。若长窗只支持每小时 12 个，则以每小时 12 个为准。这是估算，实际每请求成本会随任务变化。仅将并发上限降到 1 无法落实这个间隔。

**如何验证。** 对比[实时报表字段](https://github.com/james-6-23/codex2api/blob/c5f0b276429130f336ab5c5765594893a8ef94ba/admin/account_live.go#L13-L41)中的基础并发、动态并发、当前占用、两窗已用比例、更新时间、重置时间和暂停窗口。分别观察多个独立会话与同一活跃会话，按每个账号同一重置窗口内的百分比增量估计消耗速度。跨重置点切分统计。要解释调度决定，可再增加各窗配速比、限制来源、预计耗尽时刻以及首次绑定和复用计数。

---

[← Token 刷新机制](./03-token-refresh.md) · [返回目录](../README.md) · [合并刷新与安全重试 →](./05-refresh-coalescing.md)
