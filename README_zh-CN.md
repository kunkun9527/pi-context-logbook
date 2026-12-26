<div align="center">

# pi-context-logbook

**长 Pi 会话的后台压缩：对缓存友好，原始消息一条不丢。**

[English](README.md) · 细节：[工作原理](docs/HOW-IT-WORKS.zh-CN.md)

</div>

<p align="center"><img src="assets/features.zh-CN.svg" alt="特点：后台压缩、压缩后缓存照样命中、原文随时取回、再长的历史也不漏、你的要求不会被压丢、轻量随时退回" width="800"></p>

[Pi coding agent](https://github.com/earendil-works/pi-coding-agent) 的上下文压缩扩展。上下文涨到阈值时，后台把旧消息写成笔记，等到安全点再换上去：Pi 空闲时，或运行中两步之间。笔记只往后追加，前面的前缀照样命中缓存；原始消息一直留在会话里，模型随时可以用 `recall` 取回。笔记默认由会话的主模型来写；想省钱的话，可以在 `/ctx-settings` 里换成更便宜的模型（下面的实测用的就是 Claude Haiku 5.5）。

## 安装

需要 Pi 1.2.0 及以上（开发和实测用的是 1.7 及以上），以及 Node.js 22.19.0 及以上。

```bash
pi install npm:pi-context-logbook
```

想固定版本，就在后面加 `@<版本号>`，版本见 [Releases](https://github.com/kunkun9527/pi-context-logbook/releases)。也可以从 git 安装：`pi install git:github.com/kunkun9527/pi-context-logbook`。

然后启动 Pi（正在运行的会话里执行 `/reload`），再执行 `/ctx-status`，第一行以 `compaction: on` 开头，就说明已经加载。

注意：

- 不要和 `billion-context-pi-lean` 同时启用，两者都会接管压缩。
- 扩展不改 Pi 的任何设置：在 `/ctx-settings` 里关掉 `compaction`，或者移除这个包，Pi 就回到自带的压缩。

## 0.5.0 有哪些变化

- 后台触发线和运行中兜底线现在会先扣除 Pi 的 `compaction.reserveTokens`（含按模型 `compaction.modelOverrides`）并按可用窗口自适应，让 128K–272K 模型也能在兜底前启动后台压缩；1M 窗口默认保持 200K / 500K 不变。
- 笔记转录稿和默认 `recall` 面对超长工具或命令输出时，现在会优先摘录隐藏的首条报错上下文或输出 JSON / NDJSON 结构概要，同时不改动 Pi 保存的原始消息。
- 溢出恢复不再等待或复用后台结果；可选追赶失败时在安全前提下保留有效首轮结果；分段合并只在严格缩小时提交，避免越合越大白打穿缓存。
- 任务卡新增已核实事实/参数与中间产物栏，大跨度自动放宽笔记上限，配置改为有界原子保存（含 Windows 文件锁重试），`/ctx-status` 同步展示会话 `recall` 与压缩前后估算。

## 工作原理

<p align="center"><img src="assets/how-it-works.zh-CN.svg" alt="一次压缩的四步：上下文涨满、后台写笔记、在安全点换入、下一次请求" width="800"></p>

## 为什么对缓存友好

<p align="center"><img src="assets/cache.zh-CN.svg" alt="两次压缩之间前缀逐字节不变；压缩后第一次请求的缓存命中率从 26–39% 提高到 85–88%" width="800"></p>

Pi 1.7 及以上，笔记模型与当前主模型相同时，写笔记也能复用主请求的提示缓存前缀。详见[复用与回退条件](docs/HOW-IT-WORKS.zh-CN.md#笔记调用如何复用提示缓存)。

两次压缩之间，前缀（系统提示、固定开场和已有的笔记）逐字节不变，直接从缓存读取，只有新分段、任务卡和最近消息需要写入缓存。真实 provider 实测中，压缩后第一次请求的缓存命中率为 85–88%（加固定开场之前是 26–39%），不压缩的轮次为 97–100%。

## 命令

| 命令 | 说明 |
| --- | --- |
| `/compact [说明]` | 立刻压缩，同样由笔记模型来写；附加说明只对这一次生效 |
| `/ctx-settings` | 打开设置面板 |
| `/ctx-status` | 查看当前笔记、预算、原文取回次数和上次压缩的估算节省量 |

如果 `/compact` 显示 `Command cancelled.`，请查看 Logbook 的通知。例如，`(format)` 表示笔记分区格式或来源编号不合规。`Nothing to compact (session too small)` 则是 Pi **在调用扩展前**就可能做出的判断。详见[两处设置的区别](docs/HOW-IT-WORKS.zh-CN.md#和-pi-自带压缩的关系)。

## 常用设置

配置文件是 `~/.pi/agent/context-logbook.json`，一般用 `/ctx-settings` 修改。

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `compaction` | `true` | 总开关。关掉后退回 Pi 自带的压缩；已有笔记和 `recall` 仍可用 |
| `triggerTokens` | `200000` | 后台压缩触发线；主模型窗口较小时可下调 |
| `hardTokens` | `500000` | 运行中兜底线；为 Pi 预留量和后台计算留出空间 |
| `keepRecentTokens` | `5000` | 压缩后保留的最近消息 |
| `model` | `main` | 写笔记的模型：`main`（会话主模型）或 `provider/id` |
| `modelThinking` | `default` | 独立写笔记调用的思考等级（`default` / `off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`）；复用主缓存时保持主请求等级 |
| `thinking` | `compaction` | 旧 thinking 什么时候丢：`compaction` / `turn` / `keep` |

1M 窗口仍默认 200K/500K。小窗口的实际阈值见 `/ctx-status`。笔记转录和非 full 的 recall 为超长工具输出生成限长预览；`recall({from, full: true})` 仍可取回原文。

全部字段见[工作原理](docs/HOW-IT-WORKS.zh-CN.md#配置)。

## 实测

真实 provider 测试（Claude Haiku 5.5）记录在 [docs/VERIFY.md](docs/VERIFY.md)：连续压缩 6 次后，关于 12 个文件的问题仍然全部答对；一次运行中压缩 6 次，没有中断。0.2.1 复测 3 轮共 18 次压缩，全部复用主请求，包括每轮第一次。

## 与同类扩展对比

2026-12-10 对照 billion-context 0.1.219 和 pi-blackhole 0.5.20 核对，依据它们的 README 和已发布的包。

| | pi-context-logbook | billion-context | pi-blackhole |
| --- | --- | --- | --- |
| 什么时候压缩 | 达到阈值后在后台写笔记，等 Pi 空闲或运行中两步之间再换上 | 上下文变长时，由主模型在自己的回合里调用压缩工具；输入超出窗口时有兜底 | 运行结束时超过阈值就压缩；Pi 自身的触发（溢出、`/compact`）也由它接管 |
| 摘要由谁写 | 你选的模型：默认主模型，也可换更便宜的 | 会话主模型 | 确定性提取，不调模型；另有三个后台 worker（单独的模型调用）补充观察记录 |
| 压缩后的缓存 | 笔记只往后追加；真实 provider 实测压缩后第一次请求命中 85–88% | 官方称对前缀缓存友好（这里没有核实数字） | 默认把旧对话整段替换成一块；追加模式需手动开启 |
| 原始消息 | 留在会话里，用 `recall` 取回 | 用 `decompress` 还原，用 `search_context` 搜索 | `recall` 直接搜原始会话文件 |
| 每次请求固定多带的提示（实测） | 234 | 4,009，其中 1,969 是内置子代理工具，可以关掉 | 510 |
| 适用范围 | Pi | Pi、OpenCode、Codex、Claude Code 等 | Pi |

固定提示指扩展给每次请求加上的工具定义和系统提示文字。测法：每个扩展单独装进 Pi 1.7.0，按字符数 ÷ 4 向上取整估算；不是计费 token，也不含 Pi 内置工具和对话本身。

别人更强的地方：billion-context 支持很多种 agent，并由模型自己决定折叠哪些内容；pi-blackhole 的压缩本身不调模型，而本扩展每次压缩要调一次模型。

## 开发

```bash
git clone https://github.com/kunkun9527/pi-context-logbook.git && cd pi-context-logbook
npm ci
npm run check      # tsc + node --test
python scripts/diagrams.py assets   # 重新生成示意图
```

## 许可

MIT
