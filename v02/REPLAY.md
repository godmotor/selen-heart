# Selen 的心 v0.2 · 关系推理离线回放

在仓库根目录运行（本轮核验使用 Node.js v26.12.1）：

```sh
node v02/replay.mjs cases.json > results.json
node v02/replay.mjs - < cases.json
```

`relation` 模式只调用关系冲动的 [`inferRelation`](relation.mjs)：入参是已绑定实体 ID、已标明核验状态的关系记录，不喂自然语言。它不经过听见、注意、召回、感受、竞争或执行，不访网、不问教师、不写记忆；出处 ID 仅供回查，不会被回放器读取或认证。它不能测抽取质量、表达自然度或整颗心的行为。

## 输入：`selen-heart-replay/1`

UTF-8 JSON，**一个对象，不是 JSONL**。顶层仅有 `schema_version`、非空 `cases`。每题仅有唯一的 `case_id`、`mode: "relation"`、`input`，以及可选的非空 `expect`。ID 用非空字符串，不带首尾空白或控制字符；不要用显示名替代实体 ID。不同实体即使同名也不能拼接中项。

| `input` 字段（五项都必填） | 内容 |
|---|---|
| `scope` | `profile_id`、`account_id`、`conversation_id` 均为 ID；可加 `workspace_id`，有无该字段也参与匹配。 |
| `as_of_utc_ms` | 非负安全整数，UTC 毫秒。固定查询时间，不用运行时钟。 |
| `query` | `from_id`、`to_id`、`relation_id`、`direction` 四个 ID。`from_id` 与 `to_id` 是指定方向的起点和终点。 |
| `records` | 数组。每条可用前提有 `record_id`、`scope`、`status: "verified"`、`valid_from_utc_ms`、`valid_to_utc_ms` 和 `conclusion`。时间窗为 `[valid_from_utc_ms, valid_to_utc_ms)`；后者为 `null` 表示无截止。`conclusion` 有与 `query` 同形的四个字段，另有 `polarity: "positive" \| "negative"`、非空 `evidence_refs`（出处 ID 数组）。 |
| `relation_rules` | 数组。指定的 `relation_id`、`direction` 须恰好命中一条规则；该条必有 `rule_id`，`transitive: true`，`asymmetric` 为布尔值。`asymmetric: true` 时，影响该命题的有向环是冲突。 |

时间不适用、作用域不符、未核验、无出处、方向或关系不符的记录不会当作前提。可以用这些记录构造负对照，但真实题应只携带获准的最小结构与出处 ID，不放原始历史、整文件或凭据。合格的中间路径至少两条边；单条直达边不能交作传递证明。`derived` 是从输入前提推出的结构性结论，不是对前提真伪的独立认证。

### 最小可运行例（规格夹具，不是评测集）

把下方 JSON 保存为 `cases.json`。固定两条前提「钥匙在箱内」「箱在房间内」，核验结论、完整路径和每条边的出处。

```json
{
  "schema_version": "selen-heart-replay/1",
  "cases": [{
    "case_id": "key-box-room",
    "mode": "relation",
    "input": {
      "scope": {"profile_id":"fixture","account_id":"fixture","conversation_id":"fixture"},
      "as_of_utc_ms": 20,
      "query": {"from_id":"key","to_id":"room","relation_id":"inside","direction":"inner_to_outer"},
      "records": [
        {"record_id":"minor","scope":{"profile_id":"fixture","account_id":"fixture","conversation_id":"fixture"},
         "status":"verified","valid_from_utc_ms":0,"valid_to_utc_ms":null,
         "conclusion":{"from_id":"key","to_id":"box","relation_id":"inside","direction":"inner_to_outer","polarity":"positive","evidence_refs":["src:minor"]}},
        {"record_id":"major","scope":{"profile_id":"fixture","account_id":"fixture","conversation_id":"fixture"},
         "status":"verified","valid_from_utc_ms":10,"valid_to_utc_ms":30,
         "conclusion":{"from_id":"box","to_id":"room","relation_id":"inside","direction":"inner_to_outer","polarity":"positive","evidence_refs":["src:major"]}}
      ],
      "relation_rules": [{"rule_id":"inside-v1","relation_id":"inside","direction":"inner_to_outer","transitive":true,"asymmetric":true}]
    },
    "expect": [
      {"path":"/status","equals":"derived"},
      {"path":"/claim","equals":{"from_id":"key","to_id":"room","relation_id":"inside","direction":"inner_to_outer"}},
      {"path":"/entity_path","equals":["key","box","room"]},
      {"path":"/premise_record_ids","equals":["minor","major"]},
      {"path":"/steps/0/evidence_refs","equals":["src:minor"]},
      {"path":"/steps/1/evidence_refs","equals":["src:major"]}
    ]
  }]
}
```

## 判分与输出

- `expect` 每项仅含 `{ "path": JSON Pointer, "equals": JSON 值 }`，按题的 `actual` 查询，`""` 指整个结果，`~0` 与 `~1` 分别表示 `~` 与 `/`。精确比较 JSON 值：对象键顺序不计，数组顺序计，路径缺失不等于 `null`。一题所有断言满足才为 `pass`；任一不满足为 `fail`；没给 `expect` 为 `unscored`，不计通过。
- `actual` 返回 `status`、`reason`、`claim`、`entity_path`、`steps`、`premise_record_ids`、`evidence_refs` 和 `conflicts`。`status` 可为 `derived`、`unresolved`、`conflict` 或 `not_representable`。成功时 `steps` 依路径顺序保留逐边的记录、规则、方向、时间与出处；冲突时证据在 `conflicts[].steps`，不产出结论。缺前提等合法负例不是输入错误，应明确标注期望状态与理由，避免只核对「没有结论」。
- 标准输出为 `selen-heart-replay-result/1`：`summary` 含 `cases/passed/failed/unscored`，`cases` 按输入顺序返回 `case_id/mode/verdict/checks/actual`。每条 `checks[]` 给出 `path/expected/found/actual/pass`。报分母用 `passed + failed`，另列 `unscored`；一个题的多条断言不当成多个样本。

| 退出码 | 含义 |
|---|---|
| `0` | 算完且无断言失败；仍可能有未评分题。 |
| `1` | 算完但有断言失败；标准输出仍是完整结果。 |
| `2` | 用法、文件、JSON、版本或输入结构有误；错误写标准错误，没有部分成绩。 |
| `3` | 回放内部异常；错误写标准错误，不计题目失败。 |

独立评测先冻结自己的输入与期望，不从 `actual` 反填标签。例如在同一题上只改中项 ID、给定时间或逐边出处，分别核验推导失败和出处错配能否被区分。本仓的 `node --test v02/*.test.mjs` 是规格回归，不是独立评测成绩。
