# Selen 的心 v0.2 · 离线召回与静息复习

BMW 已接入逐焦点词面召回。静息复习默认关闭，只有宿主显式开启，并在空拍确认提交后给出实时静息许可，才会尝试复习。这是离线内存实现；不接真实语料库、模型或生产调度，不改旧核和网页。

## 怎么用

- `buildRecallBroker(options)` 默认跑 BMW。传 `lexical_mode: 'exhaustive'` 关闭词面剪枝作同版对照，不关闭场景路。独立 `broker(request)` 同步返回；经 `createOfflineHeart().step` 传入 `recall: broker` 时，由宿主给单调时钟上下文，默认整批软截止 `20 ms`。迟到的焦点报 `memory_unavailable` / `recall_timeout`，不是 `no_evidence`；已按期返回的焦点保留。非协作的同步回调无法在同一线程被抢占。
- 使用复习时，`createRecallMemory(options)` 建单作用域内存库，`createOfflineHeart(config, { memory, resting_review:true })` 开启。每拍从 `memory.snapshot().manifest` 送入版本与窗 ID。宿主实际发布 `result.next_state` 后，才调用 `heart.afterCommit(result, {readActivity})`；不要让后台 Promise 阻塞下一条输入。新输入在**进队列时**调用 `heart.interruptReview()`，别等到下一个空拍。`readActivity()` 必须读真实队列、前台待办、作用域、时钟 epoch、状态版本与控制版本；不能用固定「永远静息」占位。
- 常驻项与无词项的记录不提名。最早到期旧经历必须从完整词面榜里按原出处找回才加固。只写 `retention` 和 `last_reviewed_utc_ms`，不写经历、关系、可信度、事实或动作，也不刷新 `last_recalled_utc_ms`。后续拍读新版本，已绑定的旧快照仍可重放。索引不重建；内存更新不提供落库或重启恢复。

### 最小可运行示例

在仓库根目录把以下块作为 `node --input-type=module` 的标准输入运行。例子只人工推进空拍时间，**不代表生产定时器或前台状态**。

```js
import { createOfflineHeart, createRecallMemory, createState, VERSION } from './v02/index.mjs';
const scope = {profile_id:'demo', account_id:'demo', conversation_id:'demo'};
const clock_epoch = 'demo', base = 1_000_000, control_revision = 0;
const memory = createRecallMemory({scope, version:'demo-mem', window_edges_s:[0,null],
  scene_mode:'normalized_strength', moments:[{
    scope, moment_id:'m1', origin_id:'o1', occurred_utc_ms:base-700_000,
    terms:['石头'], vector:{}, cred:1, retention:1, evidence_refs:['demo:source1'],
  }]});
const heart = createOfflineHeart({version:'demo'}, {memory, resting_review:true});
let state = createState({scope, clock_epoch});
const readActivity = () => ({scope, clock_epoch, state_revision:state.revision,
  control_revision, queue_empty:true, foreground_pending:false}); // 仅空拍夹具
async function emptyBeat(now_ms) {
  const result = await heart.step(state, {scope, clock_epoch, control_revision,
    schema_version:VERSION, beat_id:`b${now_ms}`, now_ms, as_of_utc_ms:base+now_ms,
    queue_watermark:{complete:true}, events:[], recall_snapshot:memory.snapshot().manifest});
  if (result.status !== 'committed') throw Error(result.reason);
  state = result.next_state;
  return heart.afterCommit(result,{readActivity});
}
console.log(await emptyBeat(0));     // not_requested / idle_dwell
console.log(await emptyBeat(3000));  // reviewed / o1 / retention 1.25
```

## 复跑

```sh
npm test
node v02/recall-bench.mjs --size 10000
node v02/review-probe.mjs
```

压测和开关探针使用合成经历。`recall-bench.mjs` 在同一批查询上对照 BMW 与穷举；
软截止时要连同 `ready` 和超时数读，不把截断耗时当作完整召回耗时，也不把整批召回当整拍耗时。
本开发版不含历史冻结对照包、旧压测读数或真实历史语料。
