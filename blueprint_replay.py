#!/usr/bin/env python3
"""Deterministic example with synthetic input, an in-memory file, and no providers."""
from __future__ import annotations

import argparse
from dataclasses import asdict, dataclass
import hashlib
import json
import math
import re


TEXT = "把 todo.md 第一行的「牛奶」改成「豆浆」。"
BEFORE = "牛奶\n鸡蛋\n".encode()
AFTER = "豆浆\n鸡蛋\n".encode()
THETA, GAP, WAIT, E0 = .09, .10, .02, .01
K, EPS, SEED = .45, .05, .20
DT_MS, AROUSAL = 50, 1.
INTENT = "intent:replace"
CUES = {INTENT: .60, "file:todo.md": .20, "line:1": .10,
        "slot:old_and_new": .10, "ambient:notice": .08}
# Two fixed historical profiles for the example. The incoming turn does not
# mutate them. Only the intent is an anchor; the other cues are context.
MOMENT_SHAPE = {INTENT: .645, "file:todo.md": .215,
                "line:1": .1075, "slot:old_and_new": .1075}
MOMENT_SCALES = (("origin-a", .8563488385776753), ("origin-b", .6831300510639732))
MOMENTS = tuple((origin, {cue: level * scale for cue, level in MOMENT_SHAPE.items()})
                for origin, scale in MOMENT_SCALES)


@dataclass(frozen=True)
class Edit:
    path: str
    line: int
    old: str
    new: str


EDIT = Edit("todo.md", 1, "牛奶", "豆浆")
SCOPE = ("selen", "demo-account", "demo-chat", "demo-workspace")


def bind(text: str) -> tuple[Edit | None, dict]:
    # Only the two equivalent spellings of line 1 in this particular fixture.
    m = re.fullmatch(r"把 (?P<path>[a-zA-Z0-9_.-]+) 第(?P<line>一|1)行的「(?P<old>[^「」\r\n]+)」改成「(?P<new>[^「」\r\n]+)」[。]?", text)
    if m is None or m["old"] == m["new"]:
        return None, {}
    spans = {name: [len(text[:i].encode()), len(text[:j].encode())]
             for name in m.groupdict() for i, j in (m.span(name),)}
    return Edit(m["path"], 1, m["old"], m["new"]), spans


def score(*, cues=CUES, profiles=MOMENTS, dt_ms=DT_MS, arousal=AROUSAL) -> dict:
    focal = sorted((s for s in cues if cues[s] >= .01), key=lambda s: (-cues[s], s))[:4]
    a = 1.5 * (.15 + .85 * arousal) * min(dt_ms / 1000, .2) if focal else 0.
    total = sum(cues[s] for s in focal)
    gains = {s: a * cues[s] / total for s in focal}
    e = {s: cues[s] + gains[s] for s in focal}
    fresh = e.get(INTENT, 0.)
    by_origin = {}
    for origin, vector in profiles:
        pairs = [(e.get(s, 0.), vector.get(s, 0.)) for s in sorted(e.keys() | vector.keys())]
        bottom = sum(max(x, y) for x, y in pairs)
        seg = sum(min(x, y) for x, y in pairs) / bottom if bottom else 0.
        q = .25 + .75 * seg**2 if INTENT in e and INTENT in vector else 0.  # sim=T=cred=1 and F_rec=0
        by_origin[origin] = max(by_origin.get(origin, 0.), q)
    q = tuple(by_origin[k] for k in sorted(by_origin))
    c = 1 - math.prod(1 - x for x in q)
    denominator = sum(x**2 for x in q)
    fractions = tuple(x**2 / denominator for x in q) if denominator else ()
    b = tuple(fresh * c * f for f in fractions)
    g_recalled = K * sum(b)  # two edges for the same operation; each lag=0 and z=1
    g = max(SEED, g_recalled)
    value = math.tanh(.8)
    d = g * (value + EPS)
    margin = (d - WAIT) / max(d, E0)
    return {"attention_u": a, "focal": focal, "gains_u": gains,
            "dR_u": fresh, "dV_u": 0., "q": q, "support": c,
            "fractions": fractions, "recall_u": b, "G_u": g,
            "G_recalled_u": g_recalled, "rho": 1.0 if b and sum(b) else None,
            "Q": value, "D_u": d, "wait_u": WAIT, "margin": margin}


def decide(edit: Edit | None, rank: dict, *, direct: bool = True) -> str:
    if not direct:
        return "observe"
    if not edit or not all((edit.path, edit.old, edit.new)) or edit.line < 1:
        return "escalate:missing_args"
    if rank["D_u"] < THETA:
        return "escalate:insufficient_support"
    if rank["margin"] < GAP:
        return "escalate:competing_actions"
    return "propose"


def expected_bytes(before: bytes, edit: Edit) -> bytes:
    before.decode("utf-8", errors="strict")
    if b"\r" in before.replace(b"\r\n", b""):
        raise ValueError("unsupported_line_endings")
    old, new = edit.old.encode(), edit.new.encode()
    lines = before.split(b"\n")
    if before.endswith(b"\n"):
        line_count = len(lines) - 1
    else:
        line_count = len(lines)
    if (not old or not new or old == new or any(ch in old or ch in new for ch in (b"\n", b"\r"))
            or not 0 < edit.line <= line_count):
        raise ValueError("invalid_binding")
    idx = edit.line - 1
    first = lines[idx].find(old)
    if first == -1 or lines[idx].find(old, first + 1) != -1:
        raise ValueError("non_unique_match")
    lines[idx] = lines[idx][:first] + new + lines[idx][first + len(old):]
    return b"\n".join(lines)


def receipt_status(expected: bytes, readback: bytes | None, *, attributed: bool) -> str:
    if readback is None or not attributed:
        return "unknown_commit"
    return "verified" if readback == expected else "failed"


def style_plan(valence: float, *, cause: str = "own", direct: bool = True) -> dict:
    flat = valence <= -.25 and cause in {"own", "current_peer"}
    return {"tone": "flat" if flat else "neutral", "reply_delay_ms": 0 if direct else 250,
            "max_sentences": None if direct else (1 if flat else 2),
            "max_graphemes": None if direct else (40 if flat else 72)}


def reply(status: str, *, flat: bool = False) -> str:
    return {"verified": "改好了" if flat else "第一行改好了",
            "awaiting_confirmation": "等你确认", "canceled": "已取消，没写文件",
            "denied": "没有权限，没写文件", "stale_preflight": "文件有变化，没写文件",
            "failed": "读回结果不对，未验证成功",
            "unknown_commit": "还不能确认有没有改上"}[status]


def wake_probe() -> dict:
    # Two snapshots. This wake does not alter the accumulated pressure.
    start_ms, delta_ms, pressure = 1000, 50, .80
    hold_until_ms = start_ms + 60_000
    after = 1 - (1 - pressure) * 2**(-delta_ms / (1000 * 3600 * 16))
    can_sleep = after >= .67 and start_ms + delta_ms >= hold_until_ms
    return {"start_ms": start_ms, "delta_ms": delta_ms, "pressure_before": pressure,
            "pressure_next": after, "awake_until_ms": hold_until_ms, "can_sleep_next": can_sleep}


def window_probe() -> dict:
    lag_ms, offset_ms, incoming, remaining = 200, 60, .08, .12
    w_ms = max(60., .15 * lag_ms)
    matched = min(remaining, incoming * math.exp(-.5 * (offset_ms / w_ms)**2))
    return {"lag_ms": lag_ms, "offset_ms": offset_ms, "window_ms": w_ms,
            "matched_u": matched, "unmatched_u": remaining - matched,
            "charge_u": matched / K}


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def action_key(turn_id: str, before: bytes, edit: Edit = EDIT) -> str:
    fields = [SCOPE, turn_id, "replace_exact@1", asdict(edit), sha(before)]
    return sha(json.dumps(fields, ensure_ascii=False, sort_keys=True,
                          separators=(",", ":")).encode())


@dataclass(frozen=True)
class Preview:
    turn_id: str
    key: str
    before: bytes
    expected: bytes


class MemoryEditor:
    """Single-file host fixture. No filesystem or production approval wiring."""

    def __init__(self, data: bytes = BEFORE):
        self.data = data
        self.writes = 0
        self.attempts: dict[str, str] = {}
        self.turn_keys: dict[str, str] = {}

    def prepare(self, turn_id: str, edit: Edit) -> Preview:
        if edit.path != EDIT.path or len(self.data) > 64 * 1024:
            raise ValueError("outside_demo_capability")
        return Preview(turn_id, action_key(turn_id, self.data, edit), self.data,
                       expected_bytes(self.data, edit))

    def dispatch(self, preview: Preview, *, approval: str | None = None,
                 canceled: bool = False, permit: bool = True, fault: str = "") -> str:
        # The test injects a trusted, exact approval. Caller strings do not
        # confer authority in the real host. Simulate only this single adapter.
        prior_key = self.turn_keys.get(preview.turn_id)
        if prior_key is not None:
            return self.attempts[prior_key]
        if canceled or not permit:
            status = "canceled" if canceled else "denied"
        elif approval is None:
            return "awaiting_confirmation"
        elif approval != preview.key:
            status = "denied"
        elif self.data != preview.before:
            status = "stale_preflight"
        else:
            self.turn_keys[preview.turn_id] = preview.key
            self.attempts[preview.key] = "dispatching"
            self.writes += 1
            self.data = preview.expected + (b"!" if fault == "bad_readback" else b"")
            readback = None if fault == "timeout_after_write" else self.data
            status = receipt_status(preview.expected, readback, attributed=True)
        self.turn_keys[preview.turn_id] = preview.key
        self.attempts[preview.key] = status
        return status


def demo() -> dict:
    turn_id = "turn-demo-1"
    edit, spans = bind(TEXT)
    assert edit is not None
    r = score()
    host = MemoryEditor()
    preview = host.prepare(turn_id, edit)
    absent, _ = bind("把那个文件改一下")
    waiting = host.dispatch(preview)
    writes_before_approval = host.writes
    fact_receipt = host.dispatch(preview, approval=preview.key)
    retry_status = host.dispatch(preview, approval=preview.key)
    neutral, flat = style_plan(0), style_plan(-.30)
    return {"text": TEXT, "turn_id": turn_id, "args": asdict(edit),
            "literal_utf8_spans": spans, "rank": r, "route": decide(edit, r),
            "action_key": preview.key, "before": preview.before.decode(), "after": host.data.decode(),
            "receipt": fact_receipt, "reply_default": reply(fact_receipt, flat=neutral["tone"] == "flat"),
            "reply_flat": reply(fact_receipt, flat=flat["tone"] == "flat"),
            "writes_before_approval": writes_before_approval, "writes_after_retry": host.writes,
            "retry_status": retry_status,
            "without_args": decide(absent, r),
            "without_confirmation": reply(waiting),
            "without_attribution": receipt_status(preview.expected, host.data, attributed=False),
            "teacher_calls": 0, "wake_example": wake_probe(), "window_example": window_probe(),
            "support_example": {"raw": .136, "copies": 10, "distinct": 1 - (1 - .136)**10}}


def display_rows(d: dict) -> list[tuple[str, str, str]]:
    r, args = d["rank"], d["args"]
    b1, b2 = r["recall_u"]
    fields = " / ".join(str(args[k]) for k in ("path", "line", "old", "new"))
    return [
        (f"拍 1 · {DT_MS} ms", "听见与注意",
         f"从原话取 `{fields}`。替换线索是 `{CUES[INTENT]:.3f} U`；"
         f"总预算 `A={r['attention_u']:.3f} U`，它分到 `{r['gains_u'][INTENT]:.3f} U`，"
         f"因此带着 `dR={r['dR_u']:.3f} U` 进入回想；背景提示没进前四。"),
        ("拍 1 · 同一拍", "回想 B",
         f"两个独立来源的支持为 `{r['q'][0]:.2f}` 和 `{r['q'][1]:.2f}`，合成 `c={r['support']:.2f}`。"
         f"按平方份额 `{r['fractions'][0]:.0%} / {r['fractions'][1]:.0%}` 分到 `{b1:.5f} U / {b2:.5f} U`。"),
        ("拍 1 · 同一拍", "预测 C、竞争与路由",
         f"两条边指向同一个操作，合计 `G={r['G_u']:.5f} U`；`Q={r['Q']:.5f}`，"
         f"得 `D={r['D_u']:.5f} U`（门槛 `{THETA:.2f} U`），相对领先 `{r['margin']:.3f}`（门槛 `{GAP:.2f}`）。"
         f"两道数值门都过，交出 `{d['route']}`，此刻没有写文件。"),
        ("两拍之间", "宿主确认、派发与读回",
         f"先显示「{d['without_confirmation']}」（已写 `{d['writes_before_approval']}` 次）。用户批准预览后才写；"
         f"读回整个文件，非目标行不变。重复派发返回原回执，总写入仍是 `{d['writes_after_retry']}` 次。"),
        ("回执到达的下一拍", "对账、更新、回复",
         f"把 `{d['receipt']}` 归到本轮才显示「{d['reply_default']}」。"
         f"平实档说「{d['reply_flat']}」，文件和行号不变。按设计结清关联份额，回执可写成经历；老师调用 `{d['teacher_calls']}`。"),
        ("反例 · 同样的高分", "参数闸门",
         f"「把那个文件改一下」即使拿到上面同样的分数，也返回 `{d['without_args']}`。不派工具，Agent 先补目标。"),
        ("反例 · 字节看似正确", "归因闸门",
         f"文件碰巧已经是预期内容，却无法证明是本轮所写，回执是 `{d['without_attribution']}`，不说改好了。"),
    ]


def display_markdown() -> str:
    d = demo()
    r, w, s = d["rank"], d["window_example"], d["support_example"]
    wake = d["wake_example"]
    shape = ", ".join(f"{v:g}" for v in MOMENT_SHAPE.values())
    first_scale, second_scale = (scale for _, scale in MOMENT_SCALES)
    profiles = (f"两段经历的底向量为 `({shape}) U`（替换意图、文件、行号、新旧值槽），"
                f"分别乘 `{first_scale:.8f}` 和 `{second_scale:.8f}`。这是预先给定的演示输入，不随本轮线索重算。")
    rows = ["| 时机 | 在做什么 | 这一拍看到什么 |", "|---|---|---|"]
    rows.extend("| " + " | ".join(row) + " |" for row in display_rows(d))
    patches = d["before"].splitlines(), d["after"].splitlines()
    file_diff = f"```diff\n- {patches[0][0]}\n+ {patches[1][0]}\n  {patches[1][1]}\n```"
    return (profiles + "\n\n" + "\n".join(rows) + "\n\n**用户看到的差异：只改第一行。**\n\n" + file_diff + "\n\n"
            "<details>\n<summary>展开另外三条边界算例</summary>\n\n"
            f"- **来源去重：** `{s['copies']}` 个独立来源各给 `{s['raw']:.3f}`，合成 `{s['distinct']:.3f}`；同一来源的 `{s['copies']}` 份副本只算 `{s['raw']:.3f}`。\n"
            f"- **预期兑现：** 距目标差 `{w['offset_ms']} ms` 正好在 `±{w['window_ms']:.0f} ms` 窗边，"
            f"先记兑现 `{w['matched_u']:.5f} U`，留 `{w['unmatched_u']:.5f} U` 待结；若 `ρ=1` 且本金充足，"
            f"本次本金结算 `{w['charge_u']:.5f} U`。通道失联不作落空。\n"
            f"- **高睡压唤醒：** `t={wake['start_ms']} ms` 明确唤醒，睡压 `{wake['pressure_before']:.2f}` 不清零；"
            f"保持清醒直到 `{wake['awake_until_ms']} ms`。下一拍压力约 `{wake['pressure_next']:.5f}`，仍不能重新入睡。\n\n"
            "</details>\n\n"
            f"拍内追踪保留 `{d['turn_id']}`、UTF-8 字节片段位置与分项；它不把 `D={r['D_u']:.5f}` 当成功概率。")


def checks() -> None:
    d, r = demo(), score()
    assert d == demo(), "replay must be deterministic"
    assert "ambient:notice" not in r["focal"]
    assert math.isclose(sum(r["gains_u"].values()), r["attention_u"])
    assert math.isclose(r["dR_u"], .645)
    assert math.isclose(r["support"], .92)
    assert math.isclose(sum(r["recall_u"]), .645 * .92)
    assert math.isclose(r["G_u"], .26703, rel_tol=1e-12)
    assert score(profiles=MOMENTS + (MOMENTS[0],)) == r
    intent_only = score(cues={INTENT: CUES[INTENT]})
    assert .25 < intent_only["q"][0] < r["q"][0], "missing context must reduce overlap with a fixed experience"
    assert .25 < intent_only["q"][1] < r["q"][1]
    assert intent_only["support"] < r["support"]
    assert score(cues={})["attention_u"] == 0
    assert math.isclose(score(dt_ms=60_000)["attention_u"], .30)
    assert d["route"] == "propose" and d["teacher_calls"] == 0
    assert d["without_args"] == "escalate:missing_args"
    assert decide(EDIT, dict(r, margin=.09)) == "escalate:competing_actions"
    assert decide(EDIT, dict(r, D_u=.089)) == "escalate:insufficient_support"
    assert decide(EDIT, r, direct=False) == "observe"
    for name, (i, j) in d["literal_utf8_spans"].items():
        assert TEXT.encode()[i:j].decode() == ("一" if name == "line" else d["args"][name])
    assert bind("不要" + TEXT)[0] is None and bind("引用：「" + TEXT + "」")[0] is None
    assert expected_bytes(BEFORE, EDIT) == AFTER
    assert expected_bytes(BEFORE.replace(b"\n", b"\r\n"), EDIT) == AFTER.replace(b"\n", b"\r\n")
    assert BEFORE.split(b"\n")[1:] == AFTER.split(b"\n")[1:]
    for data, edit in (("牛奶牛奶\n鸡蛋\n".encode(), EDIT), (b"aaa", Edit("a", 1, "aa", "b"))):
        try:
            expected_bytes(data, edit)
        except ValueError as e:
            assert str(e) == "non_unique_match"
        else:
            raise AssertionError("must not pick an arbitrary occurrence")
    assert d["receipt"] == d["retry_status"] == "verified"
    assert d["writes_before_approval"] == 0 and d["writes_after_retry"] == 1
    assert d["before"].encode() == BEFORE and d["after"].encode() == AFTER
    assert d["reply_default"] != d["reply_flat"]
    assert style_plan(-.30, cause="other_peer")["tone"] == "neutral"
    assert style_plan(-.25, direct=False)["max_graphemes"] == 40
    assert style_plan(0, direct=False)["max_graphemes"] == 72
    for options, status, writes in (({"canceled": True}, "canceled", 0),
                                   ({"permit": False}, "denied", 0),
                                   ({"approval": "other-approval"}, "denied", 0),
                                   ({"fault": "timeout_after_write"}, "unknown_commit", 1),
                                   ({"fault": "bad_readback"}, "failed", 1)):
        host = MemoryEditor()
        preview = host.prepare("boundary", EDIT)
        params = {"approval": preview.key, **options}
        assert host.dispatch(preview, **params) == status
        assert host.dispatch(preview, approval=preview.key) == status
        assert host.writes == writes
    host = MemoryEditor()
    preview = host.prepare("stale", EDIT)
    host.data += b"changed elsewhere"
    assert host.dispatch(preview, approval=preview.key) == "stale_preflight" and host.writes == 0
    assert receipt_status(AFTER, BEFORE, attributed=True) == "failed"
    assert receipt_status(AFTER, None, attributed=True) == "unknown_commit"
    assert receipt_status(AFTER, AFTER, attributed=False) == "unknown_commit"
    for status in ("awaiting_confirmation", "canceled", "denied", "stale_preflight", "failed", "unknown_commit"):
        assert "改好了" not in reply(status) and "改好了" not in reply(status, flat=True)
    assert d["action_key"] == action_key("turn-demo-1", BEFORE)
    assert d["action_key"] != action_key("turn-demo-2", BEFORE)
    assert d["action_key"] != action_key("turn-demo-1", AFTER)
    assert not d["wake_example"]["can_sleep_next"] and d["wake_example"]["pressure_next"] > .67
    assert d["window_example"]["matched_u"] > 0 and d["window_example"]["unmatched_u"] > 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--markdown", action="store_true")
    args = parser.parse_args()
    if args.check:
        checks()
    print(display_markdown() if args.markdown else json.dumps(demo(), indent=2, ensure_ascii=False))
