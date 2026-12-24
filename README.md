# Knodo 网页版 → OpenAI 本地适配器

把已登录 Knodo 网页版的内部聊天接口转换成 **OpenAI Chat Completions**，供 DeepSeek Harness（DSH）、OpenAI SDK 或其他兼容客户端在本机调用。

> 非官方适配器：它复用的是浏览器登录态和 Knodo 网页端自用的 `/chat/submit` + `/stream` 协议，不是 Knodo 官方开放 API；网页升级或权限变化都可能让它失效。

## 配置 Knodo 地址（必填）

**仓库不包含任何 Knodo 部署地址。** 真实地址只配置在运行本程序的机器上，不要提交到 Git。

启动前必须提供 Knodo 部署的完整地址（包含协议；如果使用非标准端口，把端口一起写上）。可以用环境变量 `KNODO_BASE_URL`，也可以用命令行参数 `--base-url` / `-BaseUrl`：

```powershell
# 方式一：环境变量（当前 PowerShell 会话有效）
$env:KNODO_BASE_URL = 'https://your-knodo-host.example'

# 方式二：命令行参数（仅本次启动）
.\start.cmd -BaseUrl 'https://your-knodo-host.example'
```

`start.ps1` / `start.cmd` 读取地址的顺序：`-BaseUrl` 参数 → `KNODO_BASE_URL` 环境变量。没有提供地址时会直接报错退出，不会回退到任何内置域名。`server.mjs` 同样要求 `--base-url=<url>` 或 `KNODO_BASE_URL`，并会校验它是合法的 `http(s)` 地址。

地址必须以 `http://` 或 `https://` 开头，不要带用户名、密码、查询参数或 `#` 片段。末尾的 `/` 可写可不写。例如：

```powershell
$env:KNODO_BASE_URL = 'https://knodo.example.com:8443'
```

登录 Cookie 只会从你配置的地址对应的浏览器站点读取，并只会发送给这个地址；请只填写可信的部署地址。

## 启动

需要 Node.js ≥ 22，以及 Chrome 或 Edge。`start.ps1` 会优先使用本机 DSH 自带的 Node 24，找不到时再找系统 Node。

### 方式一：专用浏览器配置（默认）

在仓库目录打开 PowerShell（或双击 `start.cmd`）：

```powershell
$env:KNODO_BASE_URL = 'https://your-knodo-host.example'
.\start.cmd
```

也可以一次传入：

```powershell
.\start.cmd -BaseUrl 'https://your-knodo-host.example'
```

脚本会：

1. 用专用浏览器配置启动一个独立浏览器（`%LOCALAPPDATA%\KnodoOpenAIAdapter\browser-profile`，不影响日常浏览器），并打开你配置的 Knodo 地址；
2. 通过本机回环地址上的 Chrome DevTools（默认端口 `9225`）读取该站点的登录 Cookie 到内存；
3. 启动 `server.mjs`，监听 `http://127.0.0.1:8787/v1`。

若专用浏览器还没登录或已过期：

```powershell
$env:KNODO_BASE_URL = 'https://your-knodo-host.example'
.\start.cmd -ShowBrowser
```

会显示登录窗口；完成登录后脚本会自动等待 Cookie 并启动适配器。

### 方式二：自己提供 Cookie

在已登录的浏览器开发者工具 → Network → 任意 `/api/v1/...` 请求里复制 `Cookie` 请求头（它是登录凭据，不要发到聊天里或提交到仓库）：

```powershell
$env:KNODO_BASE_URL = 'https://your-knodo-host.example'
$env:KNODO_COOKIE = 'session_id=...'
.\start.cmd -UseEnvCookie
```

也可以直接启动。用环境变量提供 Cookie：

```powershell
$env:KNODO_BASE_URL = 'https://your-knodo-host.example'
$env:KNODO_COOKIE = 'session_id=...'
node .\server.mjs --port=8787
```

或者让程序通过本机 `9225` 调试端口读取 Cookie（此时不需要设置 `KNODO_COOKIE`）：

```powershell
$env:KNODO_BASE_URL = 'https://your-knodo-host.example'
node .\server.mjs --port=8787 --cdp-port=9225
```

使用 `--cdp-port` 时，Cookie 的域名从 `KNODO_BASE_URL` 的 hostname 自动得到。

### 检查与停止

```powershell
Invoke-RestMethod http://127.0.0.1:8787/health
Invoke-RestMethod http://127.0.0.1:8787/v1/models
```

停止：在运行适配器的终端按 `Ctrl+C`。若窗口已关但端口仍被占用：

```powershell
Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue |
  ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }
```

Cookies 不会写进源码、配置或日志。若要断开专用浏览器的本地登录态，可关闭这个专用浏览器；不要公开 `9225` 调试端口或 `8787` 服务。

## 配置到 DeepSeek Harness

在 DSH 中打开 **设置 → 模型 → 添加模型提供商 → 自定义模型 API**：

| 字段 | 值 |
|---|---|
| Provider ID | `knodo-local`（小写，保存后不要改） |
| 显示名称 | 例如 `Knodo 网页适配器` |
| API 地址 | `http://127.0.0.1:8787/v1` |
| API 协议 | **OpenAI Chat Completions** |
| API Key | 任意非空占位值；若设置了 `KNODO_ADAPTER_API_KEY`，则填那个值 |
| 模型 | 点「获取可用模型」，或手动添加 `GET /v1/models` 返回的 ID |

适配器会把 `GET /v1/models` 返回的公开模型 ID 映射回 Knodo 的原始模型名。模型列表由你配置的 Knodo 部署和账号决定，不在源码中固定。

> 只支持 OpenAI Chat Completions 协议，不要选 OpenAI Responses、Anthropic Messages 或 Gemini API 协议。

## 配置项

命令行参数优先于环境变量；`start.ps1` 另外支持 `-BaseUrl`、`-Port`、`-CdpPort`、`-Model`、`-ShowBrowser`、`-UseEnvCookie`。

| 参数 | 环境变量 | 默认值 / 说明 |
|---|---|---|
| `--base-url` | `KNODO_BASE_URL` | **必填，无默认值**；Knodo 部署地址 |
| `--port` | `KNODO_ADAPTER_PORT` | `8787` |
| `--workspace` | `KNODO_WORKSPACE_ID` | 自动选当前账号可写的空间 |
| `--model` | `KNODO_MODEL` | Knodo 配置返回的默认模型 |
| `--effort-level` | `KNODO_EFFORT_LEVEL` | `auto`；可选 `auto/disabled/low/medium/high/max` |
| `--permission-mode` | `KNODO_PERMISSION_MODE` | `default` |
| `--timeout-ms` | `KNODO_TIMEOUT_MS` | `180000`（普通请求/模型列表，不含 SSE 流） |
| `--cdp-port` | `KNODO_CDP_PORT` | 仅 `start.cmd` 默认传 `9225` |
| `--api-key` | `KNODO_ADAPTER_API_KEY` | 空（本机接口不校验） |
| — | `KNODO_COOKIE` | 未设置时必须用 `--cdp-port` |

查看帮助：`node server.mjs --help`。

## 限制与注意

- **不是官方模型 API**：Knodo 网页聊天使用的是它自己的 agent 运行时，包含工作空间上下文和工具。适配器只把文本请求交给它，再取回 assistant 的 `content`。
- **不支持 tools / function calling**：请求里的 `tools` 会被忽略，也不会返回 `tool_calls`。
- **每次 OpenAI 请求都会在 Knodo 里新建一个会话**，使用完整 `messages` 文本作为输入；会在工作空间留下对话记录并消耗配额。适配器自身不保存会话状态。
- `temperature`、`max_tokens`、`stop` 等采样参数不会传给 Knodo；`reasoning_effort` 会映射到 `effortLevel`。
- 默认 `permissionMode` 是 `default`，**不是** `bypassPermissions`；即便 `default` 也只能降低风险，不能保证 Knodo agent 不读取工作空间或尝试调用它自己的工具。建议先用内容不敏感的独立工作空间验证。
- 只支持文本和 `messages[].content` 文本分片；图片、音频、嵌入、Responses API 等未实现。`n` 只能为 1。
- 服务只绑定 `127.0.0.1`，默认不检查客户端 API Key；任何本机进程都能调用。可设置 `KNODO_ADAPTER_API_KEY` 让本机接口也校验 `Authorization: Bearer <值>`。
- Cookie 是完整登录凭据：不要公开调试端口或本机服务，不要提交 Cookie、真实部署地址或包含它们的日志/压缩包。

## 测试

```powershell
node --test .\test\openai.test.mjs
```

真实端到端测试需要先启动适配器并配置好 `KNODO_BASE_URL`，再运行：

```powershell
node .\scripts\smoke.mjs
```

## 文件

- `server.mjs`：HTTP 服务、OpenAI SSE/JSON 输出、请求校验、启动配置
- `lib/knodo.mjs`：Knodo 网页协议客户端（地址校验、submit、SSE、status、config-options）
- `lib/openai.mjs`：消息文本化、模型 ID、effort 和 OpenAI 数据形状
- `lib/cdp.mjs`：从本机回环 DevTools 读取 Cookie
- `scripts/cookie.mjs`：输出 Cookie 供环境变量使用；加 `--summary` 只看名称/有效期；需要 `KNODO_BASE_URL` 或 `--base-url`
- `scripts/smoke.mjs`：对已启动适配器的本地端到端测试
- `start.ps1` / `start.cmd`：启动脚本（必须先配置 `KNODO_BASE_URL` 或传 `-BaseUrl`）
- `test/openai.test.mjs`：离线单元测试
