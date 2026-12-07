# dsh-quark-connect

把夸克浏览器里的 **Kbot**（夸克任务助理）接成 DSH 的一个 LLM provider：`quark`，
同时**对外开一个真正的 loopback OpenAI 兼容端点**，让 `curl`、IDE、任何 OpenAI SDK 也能直接调。

和 `dsh-workbuddy-connect` 同一个思路 —— 都不复刻上游签名，而是复用你**已经登录好的那份客户端**，
只换一层运输。区别在于 WorkBuddy 自己就有 HTTP 上游，而 Kbot 的对话**根本不走 HTTP**：
它走 `chrome.quarkAiChatPrivate.sendToAgent()` 的原生消息通道。所以夸克这边的运输层是
**CDP + 页面原生桥**，再在它上面套一个和工作方式一模一样的 loopback OpenAI shim。

```
外部客户端 (curl / SDK / IDE)          DSH llm seam
        │                                    │
        └────────────┬───────────────────────┘
                     ▼
        QuarkShim   http://127.0.0.1:9340/v1   OpenAI 兼容（SSE 流式 / 非流式）
                     │
              QuarkAdapter  （DSH 侧薄适配：读 /v1/models，POST /v1/chat/completions）
                     │
                KbotBridge   JSON-RPC <-> 页面桥（session.input.submit、session/update）
                     │
                  CdpClient   DevTools 协议 <-> 正在运行的夸克窗口
```

两条入口共用同一条运输层：DSH 里的 `QuarkAdapter` 就是个 HTTP 客户端，和你在命令行敲 `curl`
走的是同一段代码。所以外部调通 = DSH 里一定通。

## 用之前：夸克需要能被 CDP 连上（插件会自己解决）

Kbot 的对话通道挂在一个真实页面里，所以插件必须能连上那个页面。普通双击启动的夸克**不带** `--remote-debugging-port`。

插件默认会自己处理：

| 夸克当前状态 | 插件行为 |
|---|---|
| 已经在 9333 上监听 | 直接用，什么都不做 |
| 在跑但没开端口 | **关掉它，带着端口重新拉起**（沿用原 profile，登录态不丢） |
| 完全没在跑 | 直接带着端口启动 |
| 关不掉 / 端口起不来 | 打一条 warn，挂静态模型表，发消息时报 `QUARK_BRIDGE_DOWN` |

不想让插件动你的窗口，就关掉 `autoLaunch`，自己启动：

```powershell
node "C:\Users\罗雨\.dsh\profiles\desktop\vendor\dsh-quark-connect\scripts\launch-quark.mjs"
```

验证端口通了：`curl http://127.0.0.1:9333/json/version` 应该返回一段 JSON（`Chrome/144...`）。

注意重启是**强制关掉**所以未保存的页面状态会丢 —— 这也是默认只在插件连不上时才触发的原因。夸克自己已经开着端口时，插件绝不会碰它。

冷启动实测（2026-12-06）：杀掉全部夸克进程 → 插件拉起 → 连上桥 → 拿到 epoch 与 8 个模型，约 1.1 秒。新窗口刚建好时 Kbot 页面的桥会晚几百毫秒才出现，插件为此重试注入脚本并等 `chrome.quarkAiChatPrivate`，不要把它当故障。

## 本机 OpenAI 兼容端点

插件起来后监听 `http://127.0.0.1:9340/v1`（端口被占会自动往上找空闲端口，启动日志里有实际地址）。

| 路由 | 说明 |
|---|---|
| `GET /healthz` | 探活，免鉴权。`{"ok":true,"service":"dsh-quark-connect","auth":…,"turns":…,"lastError":…}` |
| `GET /v1/models` | OpenAI 形状的模型列表 |
| `GET /v1/quark/status` | 桥是否连上、epoch、thread 数、模型表 |
| `POST /v1/chat/completions` | `stream: true` 走 SSE，否则返回完整 `chat.completion`，都带 `usage` |

鉴权：`shimApiKey` 默认 `'auto'` —— 每次启动随机生成一个 key 并打印在日志里
（`quark: OpenAI-compatible endpoint on … (key: …)`）。设成固定字符串就用那个值；
设成 `''` 就**关掉鉴权**（只适合本机短暂调试）。两种头都认：`Authorization: Bearer <key>` 或 `x-api-key`。

```powershell
# 看模型
curl.exe -s http://127.0.0.1:9340/v1/models -H "Authorization: Bearer <key>"

# 一轮对话（流式）
curl.exe -sN http://127.0.0.1:9340/v1/chat/completions `
  -H "Authorization: Bearer <key>" -H "content-type: application/json" `
  -d '{\"model\":\"deepseek-v4.1-flash\",\"stream\":true,\"messages\":[{\"role\":\"user\",\"content\":\"只回复一个字：好\"}]}'
```

不想开 DSH 也想单独跑这个端点：

```powershell
cd "C:\Users\罗雨\.dsh\profiles\desktop\vendor\dsh-quark-connect"
node scripts/relay.mjs --port 9340 --cdp-port 9333        # 加 --key <你的key> 开鉴权
node scripts/relay.mjs --no-launch                         # 不自动重启夸克
```

`npm bin` 里也注册了 `quark-relay`，装到 `PATH` 后可以直接敲 `quark-relay --port 9340`。

自检（**零额度**，只打 `/healthz` `/v1/models` `/v1/quark/status` 和一次 401 探针）：

```powershell
node scripts/shim-smoke.mjs --once
```

不想重启 DSH 就想确认插件能挂上去，用桩上下文跑一遍真实装配（同样零额度）：

```powershell
node scripts/mount-check.mjs            # 期望最后一行 MOUNT OK
```

它做的是 DSH 启动时会做的事：`apply(ctx, config)` → 注册 `quark` provider → 起 shim →
adapter 通过 HTTP 读回 8 个模型。`apply` 里的每一条 `ctx.effect` 会被真的 dispose 一次，
所以它同时验证了卸载路径不会漏关端口。

## 模型

provider id 是 `quark`。目录来自 Kbot 的 `models.list`（零消耗），首次挂载时拉一次，失败就用静态表：

| DSH model id | 上游 | 输入 |
|---|---|---|
| `quark-default` | `qwen3.8-flash`（Kbot 默认） | text, image |
| `qwen3.8-max` | `qwen3.8-max` | text, image |
| `qwen3.8-flash` | `qwen3.8-flash` | text, image |
| `deepseek-v4-pro` | `deepseek-v4-pro` | text |
| `deepseek-v4.1-flash` | `deepseek-v4.1-flash-1017` | text |
| `glm-5.3` | `glm-5.3` | text |
| `kimi-k2.7-code` | `kimi-k2.7-code` | text |
| `minimax-m2.5` | `MiniMax-M2.5` | text |

上游有重复 id（`qwen3.8-flash` 出现两次），按 `resolvedModel` 去重，默认那条叫 `quark-default`。
HTTP 端点里 `model` 字段写 id 或上游名都认，认不出来就落 `quark-default`。

## 配置

```yaml
- id: llm-quark
  disabled: false
  config:
    enabled: true        # 关掉就完全不注册 provider、也不起 HTTP 端点
    debugPort: 9333      # 夸克窗口的 CDP 端口
    extraPorts: []       # 备用端口，按顺序试
    systemPrompt: ''     # 每轮追加在用户消息前的系统提示
    thinking: false      # 请求 Kbot 输出思考过程
    autoLaunch: true     # 连不上时自动带着端口重启夸克
    shimEnabled: true    # 对外开 loopback OpenAI 兼容端点
    shimPort: 9340       # 起始端口，占了会自动 +1
    shimHost: 127.0.0.1
    shimApiKey: 'auto'   # 'auto' 每次启动生成并打印；固定值则用它；'' 关掉鉴权
```

配置是**热读**的：改完重启 DSH 生效。插件在 loader 树里的行来自本包自带的 `cordis.patch.yml`，
profile 层只需要一条 `- id: llm-quark` 覆盖。

> 这个 profile 的 `cordis.patch.yml` 里有历史遗留的非 UTF-8 字节，**不要用会重写编码的工具去改它**
> （PowerShell 的 `Get-Content -Raw` + `WriteAllText` 会把整份文件搞坏）。要加配置就用
> `node scripts/patch-profile-shim.mjs <cordis.patch.yml>`，改单个键用
> `node scripts/set-profile-key.mjs <cordis.patch.yml> <key> <value>`，两者都按 latin1 字节原地改、幂等。

## 会话与增量的处理方式

harness 每次调用都重发全量 `messages`，且不给会话 id（`dsh-llm` 的调用配置里没有 `sessionId`）。
而 Kbot 自己在 thread 里存对话史。所以：

1. 用首条 user 消息的 sha1 前 16 位当 session key，一个 DSH 会话对应一个 Kbot thread；
2. 记住上一轮发出去的 messages 签名（`index:role:length`），只把**新增**的部分发给 Kbot；
3. assistant 消息不回灌 —— 那是 Kbot 自己产出的，发回去会重复。

`systemPrompt` 只在首轮拼接；后续轮次只发增量。HTTP 端点和 DSH 走的是同一套逻辑，
所以你在 curl 里接着上一轮的 messages 问，Kbot 那边也接着同一个 thread。

## 已知边界

- **只支持文本**：`inputModalities` 里 vision 模型标了 image，但实际会把图片降级成
  `[图片已省略：Kbot 桥只传文本]`。要传图得另外走 `chrome.quarkAiChatPrivate`
  的上传通道，目前没做。
- **tool call 不映射**：Kbot 自己会调工具（它在页面里跑技能/浏览器），但它的工具结果不回流成
  harness 的 `tool-call` 块，所以 DSH 侧的 `tools` 参数对它无效，HTTP 端点也不实现 `/v1/tools`。
  它是"代替你操作 Kbot"，不是"Kbot 当你的工具执行器"。
- **配额是用户的**：每轮真实对话都扣夸克积分。别拿它跑压力测试。
- **页面导航会断**：中途刷新/跳转 kbot 页面，本轮会以 `kbot page read failed` 结束，
  下一轮自动重连并重建 thread（`RUNTIME_REPLACED` 也走这条自愈路径）。
- **runtimeEpoch 是硬门槛**：除了 `initialize` 和 `models.list`，所有方法都必须带当前 epoch，
  否则 `-32043 RUNTIME_REPLACED`。插件从 `initialize` 与 `agent/runtime-change` 维护它。
- **一次一轮**：同一个 thread 上并发两条 `session.input.submit` 会互相打断，所以端点内部串行。

## 卸载

```powershell
# 1) profile 里去掉 bundle 与 dependency，2) 删 junction，3) 删目录
```

对应位置：

- `C:\Users\罗雨\.dsh\profiles\desktop\package.json`（`dependencies.dsh-quark-connect`、`dsh.profile.bundles`）
- `C:\Users\罗雨\.dsh\profiles\desktop\cordis.patch.yml`（`- id: llm-quark` 那段）
- `C:\Users\罗雨\.dsh\profiles\desktop\node_modules\dsh-quark-connect`（junction）
