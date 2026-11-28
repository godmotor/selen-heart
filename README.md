# Selen 的心 · v0.2 开发版

这是可独立运行的离线原型，不是 Mineside App、QQ 桥接或生产服务。输入事件按拍处理：感受、注意、召回、竞争，输出下一拍状态与候选信号。宿主控制实时权限与状态提交；内置教师接口不连接模型，静息复习默认关闭。

## 本地运行

需要 Node.js 26（在 26.12.1 核验）；没有 npm 依赖，不需要 `npm install`。蓝图算例可选，需 Python 3.9+ 标准库。

```sh
npm test
python3 blueprint_replay.py --check
```

- [`v02/index.mjs`](v02/index.mjs)：离线运行入口，导出 `createOfflineHeart`、`createState` 与召回构建器。
- [关系推理回放](v02/REPLAY.md)：含可保存为 `cases.json` 的最小合成输入，运行 `node v02/replay.mjs cases.json`。
- [离线召回与静息复习](v02/RECALL.md)：BMW／穷举对照、复习开关与最小可运行例。

本版只带离线源码、合成夹具、测试和使用说明。没有聊天记录、角色记忆、凭据、正式评测集或旧参考核。测试验证代码与规格，不代表真实语义质量、生产验收或性能达标。
