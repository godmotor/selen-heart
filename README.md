# Selen 的心 · v0.3dev

Selen 的心用已有经验对**当下这一件事**作判断。它按拍读取事件、取回带出处的线索、检查关系、给候选动作评分；有足够根据才提议，拿不准就保留未决。心负责判断，宿主负责授权、提交和执行，模型只当老师，不替心定结论。

**这是独立的离线开发版。** `v0.3dev` 对应包版本 `0.3.0-dev`。工作树保留 [`v02/`](v02) 及其协议，并新增独立 [`v03/`](v03)：算子、具身/感受状态机、结构化逐句教学和逐题 QA；v03 不导入、包装或改名 v02 实现。`npm test` 仍只跑 v02，v03 用独立命令验收。本地 fixture 不调用真实教师或 NLP 模型；没有持久数据库、App/QQ/生产接线，也不代表自然中文理解已验证。下文分别标明设计、v02、v03 原型和未测事项。

- [本地运行与复现](#quickstart)
- [架构设计：一拍、八环和八算子](#architecture)
- [当前实现：逐文件对照](#modules)
- [教师核验与文字在线学习](#teaching)
- [验证范围与未验收项](#validation)
- [参考文献与使用边界](#literature)

<a id="quickstart"></a>
## 本地运行与复现

需要 Node.js ≥26；没有 npm 依赖，不需要 `npm install`。Python 蓝图回放可选，使用 Python 3.9+ 标准库。以下命令均在仓库根目录运行。

```sh
npm test
npm run test:v03
npm run qa:v03
npm run test:all
python3 blueprint_replay.py --check
```

最小入口：构造一个作用域和初态，由宿主送入一个空拍。`committed` 表示心产出了可提交结果，不等于宿主已把状态持久化。

```sh
node --input-type=module <<'JS'
import { createOfflineHeart, createState, VERSION } from './v02/index.mjs';
const scope = { profile_id: 'demo', account_id: 'demo', conversation_id: 'demo' };
const clock_epoch = 'demo';
const state = createState({ scope, clock_epoch });
const heart = createOfflineHeart({ version: 'demo' });
const result = await heart.step(state, {
  schema_version: VERSION, scope, clock_epoch, beat_id: 'b1',
  now_ms: 200, as_of_utc_ms: 1_000_200,
  control_revision: 0, queue_watermark: { complete: true }, events: [],
});
if (result.status !== 'committed') throw new Error(result.reason);
console.log(result.status, result.next_state.revision, result.moments_to_append.length);
JS
```

- **单测关系推理**：把[关系回放](v02/REPLAY.md)的合成用例存为 `cases.json`，运行 `node v02/replay.mjs cases.json`。可逐题核对预期、实际、判定及证明路径。
- **看召回和复习**：[离线召回指南](v02/RECALL.md)有可运行宿主例子；`node v02/recall-bench.mjs --size 10000` 用同一批合成查询对照 BMW 与穷举；`node v02/review-probe.mjs` 对照关闭、开启及前台打断复习的行为。软截止下应同时读耗时、完成数和超时数，不能拿部分结果的耗时作全量成绩。
- **看设计公式**：`python3 blueprint_replay.py --check --markdown` 生成蓝图算例表。它与当前 Node 内核是两条独立的验证路径。

<a id="architecture"></a>
## 架构设计：一拍、八环和八算子

架构取自上游《Selen 之心》及其领域设计；上游文档与运行时不是本仓的依赖。心不是长程 Agent：一拍更新当前状态，一轮通过 `turn_id` 串接多拍，一次外部动作由宿主用可核验回执结案。角色的主观信念、经过核验的关系和工具实际执行，是三件事。

```text
宿主：事件队列 / scope / 单调时钟 + UTC / 记忆快照 / 策略版本
  │
  └─→ 听见 → 注意 → 召回 → 感受 → 冲动 → 竞争 → 行动编码 → 反馈更新
        字面   焦点   出处   预判   前提   数值门槛  回答或 fc   状态与更新提案
                                                        │
宿主 ←─ 下一状态 / 路由 / 决策追踪 / 教师查询 / 更新提案 ────┘
  └─→ 真正提交后才执行拍外工作；回执作为新事件进入后续拍
```

八环是**职责顺序**，不是八个各自维护状态的服务。以 Node 实现为准：`prepareBeat` 排程、读句、选焦点并生成查询；宿主适配层收包；`finishBeat` 核对前态及控制版本，处理回执、关系与决策并组织输出。感受追踪在收尾阶段装配，不增加和弦置信度。`scope` 比较使用 `profile_id/account_id/conversation_id` 和可选的 `workspace_id`；控制版本、轮次及截止时间另验。摘要用于核对同一份输入／决策，不替代身份认证、权限校验或宿主原子提交。

| 环节 | 设计职责 | 本仓可执行到哪一步 |
| --- | --- | --- |
| 听见 | 原话先进入同一事件序列；当前拍不偷看尚未听见的句子。 | 使用 `200 ms` 句拍间隔，处理至多一句已切好的文本；取消／更正和可信回执分流，后续事件递延。`hearing` 是文本入口，不接音频设备，也不做语音识别。[3] |
| 注意 | 把已有线索和活跃状态变成逐拍查询焦点。注意容量与抽取后焦点数不是一个量。 | 版本化实验策略按窗口内相似度、全局 IDF、时间、稳定 ID 逐级排序；不足 24 个唯一候选则未决，不复制或补造。增益预算另算，不截掉 24 个检索焦点。年龄容量、20 项短期上限和 60∶40 来源比例不是当前排序系数。[2] 选择史综述则强调经验驱动的注意不止一种成分，不给本仓策略或参数定值。[18] |
| 召回 | 分焦点还原旧记录及其出处，不用召回结果越过证据门。 | `W1` 读已绑定的短期快照引用，后续窗按经历发生时间检索；词面榜与场景榜各自取前列。词面命中只是线索，不能直接当关系前提。跨焦点按原记录出处去重，仍保留各路径，不设额外的全局榜把焦点吞掉。[8][9][10] |
| 感受 | 先解释这条线索对角色意味着什么，再记正负方向；未判定不等于中性。 | 可追踪关系冲突的「违和」、核验解除后的「逻辑通顺」、分焦点的惊讶量；可选 `profile_emotion` 接收宿主提供的带出处评价。不从任意自然语言识别情绪，不把方向当强度，不靠它补证据。[15][16] |
| 冲动 | 按规范实体对齐中项，用有来源的前提组成多个候选和弦。 | 读取宿主给出的关系查询、焦点与和弦输入；只对已编码记录做已登记的同类型同方向可传递关系推导。尚无从任意文本识别八类关系、自动穷举成弦的通用模块。[7] |
| 竞争 | 在同一尺度上比较候选，再过独立的执行线与证据、权限和安全硬门。 | `score = ∏ confidence`。缺策略、不可比、并列、冲突或门未过，均无胜出提案；不自动换次席。来源层级只是标记，不能再乘一次，也不把分数读作成功概率。[17] |
| 行动 | 仅表达胜者获准的内容；工具请求和回答各走独立编码器。 | 文本按批准节点、槽和值、必要限定、样式与词表版本编码；fc 只支持注册的 `read_lines@1`。`propose` 不会读文件或发送回复；真实鉴权、派发、核验及回读由宿主负责。 |
| 反馈更新 | 只给已归因的真实结果记账；另行审核表达反馈与学习。 | 核对执行回执和用户反馈，输出和弦／构成项更新与样式候选；不会自动应用为长期关系。`moments_to_append` 在当前拍出口是空数组。静息复习的内存写入是另一条受限路径，不新增记录。[12][13] |

### 状态、时间与长记忆隔离

- **状态池**保存当前刺激元及来源：`R` 是实输入库存，`V` 是联想库存；只让符合本拍资格的增量接力。库存按经过的时间衰减；旧量持续存在不等于每拍都有新证据。预期在观察窗口内可部分兑现，只有观察水位证明确实看过该窗才可计落空；没观测到与观测后没发生分开。疲劳是暂时降权，不是安全或权限条件。[14]
- **经历及召回快照**保存原 ID、时间、作用域、出处和关系材料。按 `as_of_utc_ms` 判断是否适用，不把刚想起的旧经历当成新发生。词面 BMW 仅在某块上界**严格低于**当前榜末分时据该上界剪块，不能剪独立的场景路；相同原记录的副本不增加证据权重。[9][11]
- **语义长期学习的落点**是两个规范词项／概念之间的关系边；三段论、原话窗口和审核记录是出处与推导，不作为整段解释或自由文本规则写进语义库。事件轨迹、状态池、候选与关系边各自有写权；已有内存复习仅改保持强度与复习时刻。这不是本仓已具备持久化、审批或重启恢复的声明。
- **具身语义边界**：词项间有路径不等于已经理解或体验了路径终点。链上的每一跳是否得到支持、可不可以组合、末端是否真接到经核验的具身观测，需要分开证明。本仓接收合成文本事件和可选的宿主快照，不获取视觉、音频或真实身体观测。

### 八个原生算子

下面是**语义设计词表**。核心知识研究启发按对象、数量、空间等问题分开，但研究没有给出这一套算子。[1] v02 没有统一导出这套原算子；v03 在 `v03/operators.mjs` 独立实现并导出固定八原语。实现层把「一起替换」拆成 `together`、`replace` 两个函数，但共属一个原语家族。关系类型和组合规则可以登记，不增加第九个原语。

| 算子 | 对词项关系做什么 | 边界 |
| --- | --- | --- |
| 像不像 `alike` | 比较两个表征，给出相似度。 | 相似只找候选，不合并实体，不证明传递。 |
| 是不是 `same` | 按约定比较是否同一项；三段论中核对同一个中项。 | 关系推理按规范 ID 精确对齐，显示名相同不够。 |
| 多少 `amount` | 得到数量、长度或强度。 | 不把数值多少当价值、权限或事实置信度；字符数量也不是字节偏移。 |
| 先后 `order` | 比较有效时间／事件顺序，区分早、同时、晚或未判定。 | 先后不等于因果；有效区间和 `seq` 不能由词序猜出。 |
| 一起替换 `together` / `replace` | 表示共现，或在指定条件下换槽。 | 共现不等于同义或可任意互换；设计上是同一类，不算第九个。 |
| 关系 `relate` | 保存两端的有名、带方向的关系；路径由关系边按规则组合。 | 能造一条边，不代表边为真；不是所有关系都可传递。 |
| 空间 `space` | 在可比标尺上表示距离、方位或位置。 | 不把位置接近当作同一，也不拿它判断文件权限。 |
| 好坏 `good` | 表示对角色、目标或结果的正负评价。 | 主观评价不是真值，不能把词面好坏直接当否定解析、批准或授权。 |

`200 ms`、`24`、执行线、增益、时窗及复习预算都是工程参数，不是论文常数。注意的 IDF 排序、词面候选的 IDF 打分、场景支持度、和弦乘积也是不同的量，不能相互替代。

<a id="modules"></a>
## v0.2 当前实现：逐文件对照

列出导出仓的 28 个 Node 源模块／入口和 1 个独立 Python 蓝图脚本。下表的「宿主」指运行这份离线内核的调用者，不指本仓另有服务在运行。

### 拍与文本入口

| 模块 | 现在做什么 | 不负责什么 |
| --- | --- | --- |
| [`index.mjs`](v02/index.mjs#L62-L88) | `createOfflineHeart` 固定一份配置；`step` 把准备、带软截止的逐焦点召回、收尾连起来；`afterCommit` 和 `interruptReview` 是可选复习接口。另导出构造器和同步步进 API。 | 不持有生产队列与写锁，不内置教师模型；它的 `afterCommit` 是复习钩子，不是教师 Broker。 |
| [`contracts.mjs`](v02/contracts.mjs) | 定义 `VERSION`、标识／毫秒／引用检查、作用域键、半开区间和稳定序列化摘要。 | 摘要不是签名；格式合法不代表事件可信、作用域已认证或出处是真的。 |
| [`beat.mjs`](v02/beat.mjs#L204-L249) | `createState` 建初态，`prepareBeat` 处理事件与池并生成请求，`finishBeat` 校验前态、快照和控制版本，合并结果、路由、反馈与教师追踪。同步 `step` 使用输入 `memory_slices`。 | 不自动提交状态或落库。感受追踪不重新选出胜者。 |
| [`schedule.mjs`](v02/schedule.mjs) | `scheduleBeat` 按时间和顺序处理同域事件、排除重复／冲突投递，把取消更正、回执与文本分开，并至多取一个句子；未轮到的保留递延。 | 不开启系统定时器、查询真实前台队列或把多句转录切成句子。 |
| [`hearing.mjs`](v02/hearing.mjs#L46-L113) | `hearSentence` 区分受信直达与旁听；用已批准 `read_map` 的小句模板、类型槽和上下文守卫绑定，记 `bound/partial/ambiguous/unknown`；只有已绑定节点和获准线索规则能产 cue。 | 不做一般句法、否定作用域或指代分析，不生成或批准 `read_map`；句尾问号等窄判据不能给事实写权。 |
| [`literals.mjs`](v02/literals.mjs) | `original/span` 校验原话并保留 UTF-8 字节区间与摘要；`ordinal` 读有限汉字序数及十进制数字；`bindReadLines` 针对窄句型绑定路径、起始行与行数。 | 不按语义换写工具参数，不解析任意中文数量，不访问磁盘或验证实时文件权限。 |
| [`attention.mjs`](v02/attention.mjs) | `selectFocus` 以集合共享量和版本化规则逐级排序唯一 `sa_id`；`allocateGain` 用新量、预算、疲劳和唤醒独立安排增益。 | 不用遗失词项补焦点、用年龄猜容量或用增益名额替代召回名额。 |
| [`pool.mjs`](v02/pool.mjs) | 衰减并限制刺激元、分片和待兑现项；按出处合并新增量，结算匹配、部分兑现或过窗；从召回后继边产生联想和预期。 | 不把缺水位记作失败，不把联想或后继边直接派发为动作，不写数据库。 |

### 召回与静息复习

| 模块 | 现在做什么 | 不负责什么 |
| --- | --- | --- |
| [`recall.mjs`](v02/recall.mjs) | `compileRecallIndex` / `bindRecallSnapshot` / `buildRecallBroker`：构造单域快照的窗和索引，每焦点独立取词面和场景，保留请求键、版本、原记录、出处和贡献；`mergeRecallBatches` 验包与去重。 | 位置、时间与版本不对的包不能顶替当前焦点；`memory_unavailable` 不当作 `no_evidence`。不搜索真实聊天。 |
| [`lexical.mjs`](v02/lexical.mjs) | `indexLexical` 同时实现穷举与基于倒排上下界的 BMW；共享分值与排序口径，上界小于榜末才剪，等分不靠跳过来决定。 | 不代替实体识别，也不会为省词面开销去跳过场景证据。 |
| [`top-k.mjs`](v02/top-k.mjs) | 有界堆提供添加、榜末、排序读出；比较器由调用侧供应，词面和场景各用各的。 | 自己不打分，不跨焦点做全局截断。 |
| [`cooperate.mjs`](v02/cooperate.mjs) | `runSliced` 让同一预算下的工作协作分片、让出事件循环，检查取消和软截止；没有上下文时可同步运行。 | 不抢占任意同步阻塞，不保证墙钟时限内所有查询一定完成。 |
| [`recall-memory.mjs`](v02/recall-memory.mjs) | `createRecallMemory` 提供单域内存版本快照和到期队列；目标必须靠词项在完整榜中重新被提取，才在许可和版本再验后更新 `retention` 与 `last_reviewed_utc_ms`。 | 不按目标 ID 给自己抬分；不刷新 `last_recalled`，不改可信度、索引来源、事实或关系，不持久化。 |
| [`resting-review.mjs`](v02/resting-review.mjs) | 默认不用。启用后要求宿主已提交的完整空拍与实时静息许可；在 `3 s` 静息、至少 `60 s` 间隔、`8 ms` 软预算下尝试一次，前台进队可撤销。 | 不是常驻后台服务，无持久调度或重启恢复；空拍事件不应冒充真实宿主空闲。 |

### 关系、教师、决策、编码与反馈

| 模块 | 现在做什么 | 不负责什么 |
| --- | --- | --- |
| [`relation.mjs`](v02/relation.mjs#L55-L131) | `inferRelation` 对已绑定的关系记录找同类型、同方向的正边路径（至少两条边）；验 `verified`、出处、半开有效区间、唯一可传递规则；保留逐边路径、出处及相关严格环／正负冲突见证。 | 不解析原话，不因同名推理，不假设所有边可复合；结论来自输入前提，不独立证明前提真实。 |
| [`relation-material.mjs`](v02/relation-material.mjs) | `relationFromRecall` 只从指定、有结果的焦点中取场景命中的核验关系；对齐记录、出处与重复副本。`approvedProofMatches` 限制回答节点的路径、边引用和出处必须与推导一致。 | 词面命中不能升格为前提，来源冲突不能靠多数票解决。 |
| [`competition.mjs`](v02/competition.mjs) | `rankChords` 用同一版本尺度乘积评分；拦同来源／出处重复计入；冻结各组成置信度、分数、来源层级和门槛理由。 | 不发明默认执行线、来源乘数、相关证据校准或并列赢家，不采用次优替代。 |
| [`decision.mjs`](v02/decision.mjs) | `routeDecision` 核对事件、轮次、截止与作用域，接关系物料和竞争结果；成功只造 `propose` 与决策账本条目；教师续拍只能用于符合原约束的回答候选。 | 不直接执行，不把 `unknown` 当授权，不在教师续拍派 fc。 |
| [`teacher.mjs`](v02/teacher.mjs) | 生成最小结构化查询；核验 `TeacherEulerResult` 的精确结构、出处、包含关系与逐项裁决，再调用 `inferRelation` 复算。可选 `createTeacherBroker` 在提交后向注入的 `ask` 发请求，负责出域、去重、配额及超时。 | 没有内置模型适配器、自由文本 NLP 或失败后重生成。注入回调不是教师自行获得外部执行权限。 |
| [`teacher-loop.mjs`](v02/teacher-loop.mjs) | 只为允许核验的未决原因登记查询；校验后拍回执，将合格物料暂存；宿主在更晚一拍显式续接，须核对时效、原题信封与最新复核，再回原竞争。 | 驳回或失败即审计结案，不改变阈值、不晋升长记忆；`teacher_updates` 仅限本轮审计，不删除原前提。 |
| [`answer.mjs`](v02/answer.mjs) | `encodeAnswer` 校验批准摘要、节点绑定、来源、必表达内容与固定边界；依指定样式、构式和词表渲染，返回文本与追踪。 | 不根据三段论自由发挥、不增换事实或动作，不用风格分抵证据；不发送消息。 |
| [`fc.mjs`](v02/fc.mjs) | `encodeFc` 只给已注册的 `read_lines@1` 编码，重核字面参数与批准摘要，生成确定的调用字节。 | 不开放任意函数／文件写入，不执行工具；外部宿主仍须做实际授权与调度。 |
| [`feedback.mjs`](v02/feedback.mjs) | `createActionRecord` 冻结决策快照；`applyFeedback` 用可信回执及匹配的用户反馈做归因，产生有依据的和弦／构成项更新输出；区分失败、未执行与不确定提交。 | 不把 `unknown_commit` 或未归因当负例，不直接更新下轮置信度表或持久语义库。 |
| [`style-feedback.mjs`](v02/style-feedback.mjs) | `stageStyleFeedback` 对明确表达意见出候选；`publishLexicon` 要独立审批、版本一致及语义／表达检查记录才能产新词表。 | 核内不会自动调用发布，表达提案不是事实纠错也不是关系教学。 |
| [`emotion.mjs`](v02/emotion.mjs#L103-L161) | 个人档案级方向账本，验证宿主提供的 appraisal 和修复回执，对来源去重，记正负更新及修复审计。 | 不内置情绪强度、时间曲线、通用情绪识别或记忆强化系数；不改变权限／竞争。 |

### 独立入口与探针

| 模块 | 当前用途 | 读结果时的边界 |
| --- | --- | --- |
| [`replay.mjs`](v02/replay.mjs) | 对文件或标准输入的 `selen-heart-replay/1` 用例调 `inferRelation`；逐题输出实际值与 JSON Pointer 精确断言，区分 `pass/fail/unscored`。 | 只测结构化关系推理，不验 NLP、回执真实性或整拍能力。退出码及示例见[说明](v02/REPLAY.md)。 |
| [`recall-bench.mjs`](v02/recall-bench.mjs) | 合成经历对照 BMW 与穷举，区分逐焦点、整批、完整与超时等口径，并报告剪枝工作量。 | 不是生产延迟，也不测语义理解或角色收益。 |
| [`review-probe.mjs`](v02/review-probe.mjs) | 通过同一离线宿主接口作开关对照，验证旧快照不变／后拍读新版，以及前台到达撤销后台发布。 | 只操纵合成提交与时钟，不代表产品定时器、数据库或跨会话行为。 |
| [`blueprint_replay.py`](blueprint_replay.py#L298-L372) | 标准库回放设计中的「牛奶换豆浆」、预期兑现与唤醒算例；检查内存编辑夹具的授权、防重、读回和不确定提交。 | 不调用 Node 内核或编辑真实文件；算例门槛不是当前竞争配置。 |

### v0.3dev 独立离线实现

下列模块属于 `v03/`，与 v02 的运行时代码隔离。它们是可注入、可序列化的离线模块，不是已接入的线上心智服务。

| 模块 | 已实现的范围 | 明确未证明 |
| --- | --- | --- |
| [`operators.mjs`](v03/operators.mjs) | 固定八个原生算子；纯函数给出读数、关系边或替换结果。 | 不自行判定关系为真，不生成权限或动作。 |
| [`feelings.mjs`](v03/feelings.mjs) | 身体字段新鲜度与分类值、九个原生感受标签、睡压和睡眠转换、慢效价；显式时钟下确定性推进，支持 JSON 状态导入/导出。 | 不接真实传感器，不把缺失读数当体验，不接 v02/App 情绪管线。 |
| [`teaching.mjs`](v03/teaching.mjs) | 保存原句与观察词形，接受注入的结构化教师分析；做字段/跨度/作用域/算子门槛、一次受限结构修复、可复算三段论、逐跳 `deferred`、关系候选、人工批准回执及状态导入/导出。 | 不做自然中文 NLP，不调用真实教师；结构候选不是自动批准，内存状态不是数据库或自动恢复。 |
| [`qa.mjs`](v03/qa.mjs) → [`qa.html`](v03/qa.html) | `npm run qa:v03` 运行确定性场景和 v03 单测，按题生成输入、预期、实际、判定、证据。 | fixture 通过不等于自然语言准确率、真实教师质量或生产行为达标。 |

命令：`npm run test:v03` 只跑 v03 测试；`npm run qa:v03` 更新逐题 HTML；`npm run test:all` 同时回归 v02 与 v03。默认 `npm test` 保持 v02 基线，不会静默把两版合并。

<a id="teaching"></a>
## 教师核验与文字在线学习

### v0.2：本轮关系核验，不是持久教学

1. **发问。** 当前拍必须有可核验的关系未决项，且教师策略允许。只带同域内获准的前提、出处、版本及相关评分元数据；安全或权限硬拒绝不交老师翻案。拍结束仍为 `unknown`，需宿主另用 `createTeacherBroker(...).afterCommit(...)`，不等待模型完成本拍。
2. **回执。** `TeacherEulerResult` 已是结构化对象，不是原始中文：大前提、小前提、中项、结论、欧拉 `subset` 边与逐项出处；有冲突时需要 `premise_adjudications[]`。默认单次适配器截止 `15 s`、每账号每小时最多 3 次、去重时窗 `10 min`，也受原轮截止与取消约束。这些是工程限制，当前拒收不自动重试。
3. **复核。** 宿主提供独立的 `teacher_reviews`。心检查请求和策略版本、作用域、有效时间、两前提及中项，核对裁决来自已核验记录，用当前全部适用记录和声称的那两个正前提分别复算。例：`钥匙 → 箱子 → 房间` 必须是同一个箱子、证据在同一有效范围，且登记的包含规则允许传递。反向边、不同 ID 的同名箱子、相关负证据和严格包含环均不能靠解释补过。
4. **续拍。** 合格物料只在本轮待用。收到回执的拍不直接执行；更晚一拍要由宿主送入 `resume_teacher_request_id`，再次核验并沿原线竞争。没有持久关系审批、跨轮自动激活或跨进程恢复。

### v0.3dev：结构化逐句教学原型

`v03/teaching.mjs` 已有独立离线闭环，但老师必须由调用方以函数注入，并返回结构化分析；它不是通用 NLP，也未接 v02 的教师 broker。

| 阶段 | v03 当前行为 | 限制 |
| --- | --- | --- |
| 逐句记录 | 保存原句、scope、来源、时间和非空白 UTF-8 字节跨度；固定分词器只记观察词形。 | 观察词形不等于理解词义；分词不是 NLP 语义解析。 |
| 教师分析 | 注入回调返回 token binding、关系命题、八算子字段及三段论材料。 | 没有真实教师适配器；fixture 的结构化回执不能代表模型质量。 |
| 硬门与打回 | 校验来源、跨度、ID、算子、方向、scope 和推理；可修复的结构错误最多再请求一次；不支持的证明不产候选。 | 未经自然语言盲测，不能声称句义或命题抽取正确。 |
| 关联与 defer | 沿同域已批准图连接；一次推进一条关系边，保存路径并限制最多 16 跳。 | 16 跳是防无限循环的工程上限；未连通就保持未决，不报理解成功。 |
| 批准与落点 | 核验结果先成为候选；独立批准写入带证明链的词项关系边和回执。注意词表空启，仅获批路径端点中来自输入的词项可进入；回答语料不自动增长。 | 当前是显式内存状态与 JSON 导入/导出；无数据库、自动审批或跨会话自动恢复。 |

受控逻辑形式解析与语法约束生成提供方法参照，但不替代心核复算或真值核验。[5][6] 中文话题和省略须按句法与语境单独处理；相关研究只提供边界参考，不是本仓的解析准确率证据。[4][19]

现阶段验收覆盖本拍拒收、候选、批准、defer 单跳推进和状态快照读写；不等于已验证跨进程实际使用。后续自然中文验收仍需逐题盲测方向反转、否定、scope 泄漏、同名异 ID、出处缺失、时间边界和错误结论等负对照。

**未测／未接线：**真实自然语言解析、真实教师、线上教学请求、持久关系库、跨进程/会话自动恢复、撤回后的线上召回及视听输入。逐题 QA 的 fixture 结果不能替代这些证据。

<a id="validation"></a>
## 验证范围与未验收项

| 验证入口 | 验什么 | 不从中推出什么 |
| --- | --- | --- |
| `npm test` | 15 个测试文件覆盖[句读](v02/hearing.test.mjs)、[拍与控制](v02/beat.test.mjs)、[状态池](v02/pool.test.mjs)、[召回](v02/recall.test.mjs)、[BMW 对照](v02/bmw.test.mjs)、[静息复习](v02/review.test.mjs)、[情绪账本](v02/emotion.test.mjs)、[关系](v02/relation.test.mjs)及[关系接拍](v02/relation-beat.test.mjs)、[教师](v02/teacher.test.mjs)、[竞争](v02/competition.test.mjs)、[路由](v02/decision.test.mjs)、[回答](v02/answer.test.mjs)、[反馈](v02/feedback.test.mjs)和[回放契约](v02/replay.test.mjs)。 | 规格回归，不是独立语料准确率或模型教学成绩。 |
| `npm run test:v03` | 独立 v03 算子、感受状态机、逐句教学与 QA harness 单测。 | 不证明真实模型、线上接线或一般中文解析能力。 |
| `npm run qa:v03` | 运行 20 个确定性场景、v03 单测并生成 [`v03/qa.html`](v03/qa.html)，逐行列出输入、预期、实际、判定与证据。 | 由本地 fixture 驱动；通过不等于自然中文准确率或真实教师质量。 |
| `npm run test:all` | v02 基线与 v03 测试一起运行。 | 只验证本地离线源码，不测试 App/QQ、数据库或生产部署。 |
| `python3 blueprint_replay.py --check` | 按固定输入复算设计样例，断言原文跨度、分数、权限和回执边界。 | 蓝图的计算自洽，不代表 Node 已上线同一编辑能力。 |
| `node v02/replay.mjs cases.json` | 可以用自己的冻结前提／期望检验逐题证明和负例。 | 它不认证出处 ID 的内容，不测文本到记录的抽取。 |
| 生产服务、真实教师、语义长记忆 | **未接入／未测**：教师自由文本到关系、打回重生成、审批持久化、真实后拍学习、跨会话恢复及撤回、视觉／听觉接线。 | 这版不声称真实语义质量、具身理解、老师调用率或生产性能达标。 |

<a id="literature"></a>
## 参考文献与使用边界

文献解释为什么要区分这些现象，或提供可借鉴的算法，不证明整个架构有效。按实际核对范围标「章节」「摘要」「目录／书目」。源码里的数值、数据契约、权限和验收口径都是本项目选择。

| 主题 | 来源支持什么，读到哪一层 | 在这里怎么用，不能推出什么 |
| --- | --- | --- |
| 基础表征、注意容量 | 核心知识区分多类领域表征（摘要）。[1] Cowan 区分受控任务中的组块容量和开放任务估值（摘要）。[2] | 支持分开建模与限定单位，不证明八算子、24 焦点、年龄分档或 `200 ms` 节拍。 |
| 输入对象与注意 | 听觉／视觉对象形成和选择是两件事（摘要）。[3] | 启发把听见的候选与选择焦点分开；不表示本仓实现或测量了听觉／视觉。 |
| 中文受控读法 | Li 与 Thompson 有话题及其话语用法的章节（出版社目录）。[4] Tao 的章名聚焦普通话话题构式与自然会话（仅据书目）。[19] | 将话题省略、实体及作用域列为待查项；模板没读懂时弃权，不宣称掌握开放中文。 |
| 语义结构化 | Zettlemoyer 与 Collins 做 CCG 到逻辑式解析（ACL 书目与论文入口）。[5] Geng 等用语法约束生成适形结构（摘要）。[6] | 为受控句式和结构输出提供方法参照；结构合规并不证明前提来源、语义或结论。 |
| 欧拉表示、三段论 | 《Diagrams and Diagrammatical Reasoning》§3.1.1 描述集合包含及其能表示的推理、局限（章节）。[7] | 启发把 `S ⊆ M ⊆ P` 可视化并留下检查路径；画圈的形状、相交或布局不提供事实。 |
| 词面检索 | Robertson 讨论 IDF 的检索解释（摘要）。[8] Ding 与 Suel 研究用块上界做安全早停、与穷举结果一致的检索路线（摘要）。[9] | 用于词面排序与剪枝的算法对照；这个近似名称不等于全文算法复刻，也不证明场景检索性能。 |
| 经历与时间信息 | Hintzman 的多痕迹模型把同类经历保留为独立痕迹（摘要）。[10] Howard 等研究较长时间尺度的回忆邻近性（核到书目）。[11] | 分开独立经历与同一出处副本、保留发生时间；不能用研究题目推导具体分窗、保持率或 ORM 字段。 |
| 遗忘与提取 | Murre 与 Dros 复现列表材料的遗忘曲线（摘要）。[12] Karpicke 与 Roediger 对比复习与真正提取（摘要）。[13] | 复习要独立检索到目标才可加固，不直接重呈现；`0.5` 到期触发、`1.25` 增益与上限 `4` 均不是拟合报表。 |
| 重复刺激 | Rankin 等讨论习惯化的行为特征（综述段落）。[14] | 启发按用途记疲劳，保留「暂时降权」与「授权」的区别；不推出本实现的疲劳系数。 |
| 评价与情绪 | Scherer 的成分过程模型从评价解释情绪（摘要）。[15] Foti 与 Hajcak 比较图片前不同描述对反应的影响（摘要）。[16] | 解释先于方向记账的相邻证据；不证明角色可从文字自动重评、不确定就偏正或复读焦点必然放大情绪。 |
| 竞争与出手 | 扩散决策模型研究双选任务的证据积累（摘要）。[17] | 只作对照：本仓用可检查的乘积与门槛，不实现 DDM，不把分数解释成正确率。 |

## Sources

[1] https://doi.org/10.1037/0003-066x.55.11.1233 — Spelke, E. S. (2000). Core knowledge. *American Psychologist*, 55(11), 1233–1243.
[2] https://doi.org/10.1017/S0140525X01003922 — Cowan, N. (2001). The magical number 4 in short-term memory: A reconsideration of mental storage capacity. *Behavioral and Brain Sciences*, 24(1), 87–114.
[3] https://doi.org/10.1016/j.tics.2008.02.003 — Shinn-Cunningham, B. G. (2008). Object-based auditory and visual attention. *Trends in Cognitive Sciences*, 12(5), 182–186.
[4] https://www.ucpress.edu/books/mandarin-chinese/paper — Li, C. N., & Thompson, S. A. (1989). *Mandarin Chinese: A Functional Reference Grammar*. University of California Press.
[5] https://aclanthology.org/D07-1071/ — Zettlemoyer, L., & Collins, M. (2007). Online Learning of Relaxed CCG Grammars for Parsing to Logical Form. *EMNLP-CoNLL*, 678–687.
[6] https://aclanthology.org/2023.emnlp-main.674/ — Geng, S., Josifoski, M., Peyrard, M., & West, R. (2023). Grammar-Constrained Decoding for Structured NLP Tasks without Finetuning. *EMNLP*, 10932–10952. https://doi.org/10.18653/v1/2023.emnlp-main.674
[7] https://plato.stanford.edu/archives/fall2025/entries/diagrams/ — Shin, S.-J., Lemon, O., & Mumma, J. (2025). Diagrams and Diagrammatical Reasoning. *The Stanford Encyclopedia of Philosophy*, Fall 2025 Edition, §3.1.1.
[8] https://doi.org/10.1108/00220410410560582 — Robertson, S. (2004). Understanding inverse document frequency: on theoretical arguments for IDF. *Journal of Documentation*, 60(5), 503–520.
[9] https://doi.org/10.1145/2009916.2010048 — Ding, S., & Suel, T. (2011). Faster Top-k Document Retrieval Using Block-Max Indexes. *SIGIR*, 993–1002.
[10] https://doi.org/10.1037/0033-295X.93.4.411 — Hintzman, D. L. (1986). “Schema abstraction” in a multiple-trace memory model. *Psychological Review*, 93(4), 411–428.
[11] https://doi.org/10.3758/PBR.15.1.58 — Howard, M. W., Youker, T. E., & Venkatadass, V. S. (2008). The persistence of memory: Contiguity effects across hundreds of seconds. *Psychonomic Bulletin & Review*, 15(1), 58–63.
[12] https://doi.org/10.1371/journal.pone.0120644 — Murre, J. M. J., & Dros, J. (2015). Replication and Analysis of Ebbinghaus’ Forgetting Curve. *PLOS ONE*, 10(7), e0120644.
[13] https://doi.org/10.1126/science.1152408 — Karpicke, J. D., & Roediger, H. L., III (2008). The Critical Importance of Retrieval for Learning. *Science*, 319(5865), 966–968.
[14] https://doi.org/10.1016/j.nlm.2008.09.012 — Rankin, C. H., Abrams, T., Barry, R. J., Bhatnagar, S., Clayton, D. F., Colombo, J., Coppola, G., & Geyer, M. A. (2009). Habituation revisited: An updated and revised description of the behavioral characteristics of habituation. *Neurobiology of Learning and Memory*, 92(2), 135–138.
[15] https://doi.org/10.1098/rstb.2009.0141 — Scherer, K. R. (2009). Emotions are emergent processes: they require a dynamic computational architecture. *Philosophical Transactions of the Royal Society B*, 364(1535), 3459–3474.
[16] https://doi.org/10.1162/jocn.2008.20066 — Foti, D., & Hajcak, G. (2008). Deconstructing Reappraisal: Descriptions Preceding Arousing Pictures Modulate the Subsequent Neural Response. *Journal of Cognitive Neuroscience*, 20(6), 977–988.
[17] https://doi.org/10.1162/neco.2008.12-06-420 — Ratcliff, R., & McKoon, G. (2008). The Diffusion Decision Model: Theory and Data for Two-Choice Decision Tasks. *Neural Computation*, 20(4), 873–922.
[18] https://pubmed.ncbi.nlm.nih.gov/34499927/ — Anderson, B. A., Kim, H., Kim, A. J., Liao, M.-R., Mrkonja, L., Clement, A., & Grégoire, L. (2021). The past, present, and future of selection history. *Neuroscience & Biobehavioral Reviews*, 130, 326–350. https://doi.org/10.1016/j.neubiorev.2021.09.004
[19] https://doi.org/10.1017/9781108329019.033 — Tao, H. (2022). An Interactive Perspective on Topic Constructions in Mandarin: Some New Findings Based on Natural Conversation. In *The Cambridge Handbook of Chinese Linguistics* (pp. 635–668). Cambridge University Press.
