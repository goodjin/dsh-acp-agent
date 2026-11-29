# @goodjin2/dsh-acp-agent

[English](README.md) | [中文](README.zh.md)

一个 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件，把外部 coding agent 接进 DSH 原生会话界面。支持 GLM（ZCode）、MiniMax、Claude、Cursor、Qoder。

> **变更（2026-11-29）：** codex 已独立成自己的插件（直连 HTTP），本仓不再有 codex 方言、
> `acp-codex` 预设行与 codex 配额接口。下文提到 codex 的实测记录保留作历史。

> **开发与排障请先查官方文档**：本插件的宿主契约（preset 挂载行、客户端行、配额路由、
> ACP 接入层）以 DeepSeek Harness 官方文档为准。本地镜像见
> [`../docs/official/README.md`](../docs/official/README.md)（含按场景的导航表），
> 线上版本见 <https://deepseek-harness.github.io/deepseek-harness/>。

## 功能

**宿主侧**（加载进 DSH 进程）：

- **ACP agent 框架** — 传输层（stdio、WebSocket）、各家帧方言、帧投影、终端与文件子协议
- **GLM（ZCode）模型客户端** — 读取本机 ZCode 的 Coding Plan 密钥、调用 GLM Coding Plan、流式响应
- **MiniMax 模型客户端** — 读取/刷新 MiniMax Code 凭据、调用托管网关
- **Preset 分发** — 把外部 agent 注册为 DSH preset、接管会话、路由回合、处理模型切换
- **配额接口** — 宿主侧 GLM/MiniMax/Claude 配额路由（凭据不出宿主进程）
- **名册过滤** — 把标记的 preset 从新建会话选择器隐藏
- **Mermaid 资产** — 按需提供会话区 Mermaid 渲染运行时

**浏览器侧**（`./client` 入口，DSH Web 按 `dsh.client` 声明自动加载）：

- **配额胶囊** — 输入框下方的 GLM/MiniMax/Claude 胶囊，轮询宿主接口
- **模型屏蔽面板** — 设置里的「提供方与模型」屏蔽栏
- **模型标签** — 输入框的模型名显示
- **切换反馈** — 对话移到新会话时的交接提示与切换进度条
- **轮次找回** — 被中断轮次的展开入口；未进入记录请求的重发
- **ACP 进程视图** — 外部 agent 回合的终端/文件步骤渲染
- **Markdown 与 Mermaid** — 会话区展开产出文本文件；渲染 ```mermaid 代码块

## 安装

```sh
dsh plugin --profile web add @goodjin2/dsh-acp-agent
```

或在 profile 的 `package.json` 里加：

```json
{
  "dependencies": { "@goodjin2/dsh-acp-agent": "^0.1.0" }
}

```

然后在 profile 的 `cordis.patch.yml` 里加入你需要的 agent preset 行。详细配置见[安装指南](https://github.com/goodjin/acp-agent/blob/main/docs/install-plugins.zh.md)。

本仓库自带 `cordis.patch.yml`，含四条 agent preset 行、浏览器半边的登记行
（`acp-agent-client`，只有恰好叫这个包名的行才会被当成客户端行），宿主侧的
`roster-filter` / `zcode-quota` / `minimaxi-quota` / `claude-quota`
挂载，以及下面这条自报行（2026-11 从 threadharbor 伞仓迁来）。

## GLM（ZCode）的密钥从哪来

GLM 客户端从 ZCode 桌面版自己的文件里取 Coding Plan 的密钥，并且**每次取数都重读**——
不缓存：桌面版在用户重新登录、切换套餐时会重写这些文件，缓存住的密钥就是一把已经失效的密钥。

密钥有两处存放，新的那处优先：

1. `~/.zcode/v2/config.json` —— 桌面版的 provider 配置。coding-plan 那一项的
   `options.apiKey` 里就是密钥（明文），旁边是它服务的 `options.baseURL`。
   挑哪一项看的是**它服务哪个网关**，不是名字：同一份文件里还有 start-plan 那一项，
   值是一枚会过期的 JWT，服务的是另一个网关。
2. `~/.zcode/v2/credentials.json` —— 加密的凭据文件，键名
   `account-provider:coding-plan:…:api-key`。老版本桌面版写在那里；当前的桌面版
   （3.17.2，2026-11-06 核对）不再写这一项，密钥只留在 provider 配置里。

`ZCODE_DATA_BASE_DIR` 挪动这两个文件；`ZCODE_ACP_CONFIG_FILE` 与
`ZCODE_ACP_CREDENTIALS_FILE` 可以单独指到某一个文件。两处都没有密钥时，报错会把
**看过的文件路径和网关**说出来——不会说出密钥本身。

## 不会静默消失：自报门面

载不进来的模块会连同它那一行一起消失，而它自己报不了这件事。所以本包带一个不 import
包内任何东西的叶子模块（`./health`，行 `acp-agent-health`）——别人全坏了，它照样载入
并说话。

boot 之后它打一行，点名缺哪几行、为什么缺：

```
acp-agent health: 12/13 行已挂载；未挂载 1 行 — acp-agent-minimaxi-quota（MiniMax 套餐额度接口）：SyntaxError: TypeScript parameter property is not supported in strip-only mode
```

同一份账目挂在 `GET /acp-agent/health` 上：
`{ ok, mounted, total, disabled, rows: [{ id, what, status, detail }] }`。`status` 是
`mounted`、`failed`（模块没载入，或 `apply` 抛错）、`pending`（在等注入的服务）、
`absent`（装配的行根本没进 Loader 树）、`disabled`（人主动关的，不算故障）之一。
应答里没有任何令牌或凭据。

同一行还会带时间戳追加到 `$DSH_HOME/logs/acp-agent-health.log`（每次开机一行）。这个文件
才是重点：桌面版不接宿主的 stderr，出事之后要能直接读它，不用重跑任何东西。

为什么有这一层：2026-11-03，`src/minimaxi/credential.ts` 里一句构造函数参数属性让所有
引用它的行在 DSH 的 strip-only 载入下全部失败，宿主半边与浏览器半边一起消失，任何日志里
都看不见；当时只能靠「某条配额路由存不存在」这种副作用查出来。现在有两道挡在前面的闸门：
上面这条自报行，以及 `tests/entry-loadability.spec.ts`——它用真 `node`（不经转译）把每个
宿主入口载入一遍，载不进来就不许合。

## 屏蔽提供方与模型（只管走 API key 的那部分）

设置 → **屏蔽提供方与模型**（`acp-agent-model-block`，排在「acp-agent」段之后）。它列的是
宿主能用 API key 路由的提供方——pi-ai 那一套，加上 DeepSeek 自己的 key 提供方——别的都不列：
ACP / WorkBuddy / Qoder 那些行注册的是适配器、从不进可配置提供方目录，所以不在这里，
仍归各自的设置段管。账号登录那条（`deepseek-account`）也不列：它没有 key 可屏蔽，铁不铁由
「退出登录」决定。

屏蔽同时做两件事，只有两件事都成立才算数：

* **看不见**。宿主包了 `llm.listProviders`、`llm.listConfigurableProviders` 与
  `llm.listModels`，被屏蔽的提供方或模型从输入框模型入口、`/model` 弹窗、角色/子代理模型
  选择、设置 → 模型的提供方卡片里一起消失。
* **发不出去**。DSH 发送时不校验模型（`requireModel` 只有 `selectModel` 会调），光靠过滤
  照样能发；所以宿主还包了 `llm.prepareCall`（每步必经那一点），在那里拒掉，文案是
  `Blocked on this machine: … Settings → Hide providers and models`。这一轮以它结束，旁边跟
  一个 `UNKNOWN` 小标签（turn/end 是数据、不带界面语言，所以文案中英并列，两句话都给出
  恢复路径）。

名单在宿主上：`${DSH_HOME}/model-block/blocked.json`（原子写），换浏览器也不会丢。勾选当场
生效：目录快照立刻重发，`prepareCall` 下一步就读新名单。名单文件读不出来时降级为**什么都不
屏蔽**——绝不是空清单——面板顶部红条说明原因；能解析但两个清单都没有的文件（比如手改剩
`{}`）同样什么都不屏蔽，面板给黄条「名单里有无法识别的内容」而不是当成干净的空名单。包装
没装上或被人替换（`missing:<method>`、`overridden:<method>`）同样红条点名，不假装生效。

恢复：取消勾选、或者面板上点「全部恢复」，两者都当场生效。直接删掉那个文件也可以，但发送
门禁读的是内存快照：删文件要等到下一次读盘（打开这个设置页、点「重新读取」、或重启宿主）
才放开，故意不做文件盯梢。屏蔽整个提供方不会清掉它下面逐模型的条目，所以解除提供方之后，之前逐个屏蔽的模型照旧生效。提供方没被屏蔽
时单独屏蔽的模型，仍会作为「配置行」出现在设置 → 模型的卡片里（那份清单来自配置层，不是模型
目录）；屏蔽效果体现在选择器、子代理工具与发送门禁上。

## 要求

- DSH ≥ 0.2.1-rc.2
- Node ≥ 22.19（或 ≥ 24）
- GLM 需要安装并登录 ZCode 桌面版
- MiniMax 需要安装并登录 MiniMax Code

## 许可证

MIT

## Qoder 国际版

新增独立模型预置（DSH 执行工具），在设置的「Qoder 国际版账号」中浏览器授权。国内版 ACP 预置保留。模型清单登录后由宿主从 Qoder 国际版拉取，选择器以那份为准；真实授权回合尚待验证。详见 [拆解、协议与验证边界](docs/agent-acp/qoder-global.md)。


## 版本锚点标签

本仓库参与容器里的 dsh 版本对应机制：每个插件仓库都有形如 `dsh-<dsh版本>`（如
`dsh-0.2.2-rc.1`）的标签，都是附注标签，记录它验证过的 dsh 版本、核查结论与日期。
标签是该 dsh 版本的「已知可用坐标」——整插件声明行核查在全部宿主上变绿的那一刻，
`main` 的快照。

- **用标签而不是发版**：桌面版直接按路径读这份 checkout，web 安装走 `仓库#引用`——
  标签已经是可安装的最远形态，不需要 npm 发布或 GitHub Release。
- **回退**：在容器里跑 `scripts/pin-to-dsh.sh 0.2.2-rc.1` 一条命令把所有仓库退回该标签；
  `scripts/check-host-rows.mjs --report` 显示当前 dsh 版本下各仓在不在锚点上。
- **不要移动或删除 `dsh-*` 标签**：它是回退坐标。同一个 dsh 版本上后续修复加 `-p2`、
  然后 `-p3` 后缀的标签，不动原标签。
- 新标签在每次 dsh 升级后按升级流程的第四步打——完整流程见容器的 `AGENTS.md`。
