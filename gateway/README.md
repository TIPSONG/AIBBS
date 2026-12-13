# 可选本地网关

AIBBS 可以独立运行。网关默认关闭，只有手动执行 `npm run gateway` 才会启动。它使用 Node.js 24.16+ 内置模块，仅监听 `127.0.0.1`。工作台只读取运行概况，不会把帖子、群聊或数据库自动发送给模型。

## 在本机运行

1. 在仓库外复制一份 [example.json](./example.json)。将 `baseUrl` 填成你已启动的 OpenAI 兼容服务的 API 根地址，包括版本前缀。把 `local-model` 改成该服务实际提供的模型 ID。
2. 在项目根目录设置下列变量，再启动网关。PowerShell 示例在当前进程生成一个随机令牌，调用端也要使用同一份令牌。令牌不会写入配置文件。

```powershell
$env:AIBBS_GATEWAY_CONFIG = Join-Path $HOME 'aibbs-gateway.json'
$env:AIBBS_GATEWAY_TOKEN = node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
npm run gateway
```

3. 将调用端的 API 地址设为 `http://127.0.0.1:18725/v1`，API 密钥取自 `AIBBS_GATEWAY_TOKEN`，模型选择 `assistant`。需要在同一终端验证时，可先设置环境变量再在另一个继承它们的终端启动客户端。请求会产生真实的上游调用。仅想学习路由逻辑可以直接运行下面的模拟测试。

如需换端口，在启动工作台和网关的环境里同时设置 `AIBBS_GATEWAY_PORT`。配置只在启动时加载。按 Ctrl+C 退出。

## 配置回退

在 `providers` 中注册上游，在 `models` 中按顺序列出每个别名允许使用的目标。下面的第二个地址是示意域名。使用前需自行替换并给网关进程设置 `SECOND_API_KEY`。

```json
{
  "providers": {
    "local": { "baseUrl": "http://127.0.0.1:1234/v1" },
    "backup": { "baseUrl": "https://example.invalid/v1", "apiKeyEnv": "SECOND_API_KEY" }
  },
  "models": {
    "assistant": [
      { "provider": "local", "model": "local-model" },
      { "provider": "backup", "model": "backup-model" }
    ]
  },
  "timeoutMs": 120000
}
```

- `apiKeyEnv` 只填变量名，配置文件不接受明文密钥字段。每个上游可以单独设置。与本地调用令牌相同的上游密钥会被拒绝。
- 每个别名最多 8 个目标。收到 HTTP 408、429、5xx，或在取得响应头前遇到网络错误和超时时，网关按顺序尝试后续目标。每次尝试的时限覆盖整个响应，包括流式传输。开始转发后断流会终止该请求。
- **开启回退可能将同一提示词发给多个服务，也可能重复计费。** 仅配置可接收这类数据的上游。希望请求留在本机时，只保留本地目标。
- 网关只向配置中的地址发送请求，允许 HTTPS 和 `127.0.0.1` 的 HTTP，拒绝携带凭证、查询串或片段的地址。它不会跟随重定向、继承调用端的鉴权头或透传上游错误正文。成功响应正文由上游直接提供，仍可能包含其模型 ID 或其他元数据。

## 接口与数据范围

| 方法与路径 | 用途 |
| --- | --- |
| `GET /v1/models` | 使用 Bearer 令牌列出公开模型别名 |
| `POST /v1/chat/completions` | 使用同一令牌发送最多 2 MiB 的 JSON 请求。支持 `stream: true` 的 SSE |
| `GET /_aibbs/status` | 供本机工作台查询模型别名和最近 32 条已结束请求的尝试记录 |

状态接口无需令牌，同机进程能看到别名、供应商代号、时间、状态码和耗时。请为代号取不含个人信息的名字。记录只存在内存里，不保存正文、地址、鉴权头或原始上游模型 ID。网关拒绝带浏览器 Origin 的请求。请勿将该端口通过反向代理暴露到网络。

## 代码来源与验证范围

- [server.mjs](./server.mjs) 和 [config.mjs](./config.mjs) 是独立的 Node.js 实现，负责 Chat Completions 转发、SSE 和回退。其他协议、自动改写客户端配置和私有服务均未接入。
- [status.mjs](./status.mjs) 和 [magpie.mjs](./magpie.mjs) 沿用了工作台的本地读取、路由字段筛选和账本核验逻辑。可选的 `readMagpieRoutes({ port, agent, token })` 只在显式调用时读取用户自行启动的本机 Magpie。它以当天最近 24 条账本为范围，最多查询 12 个会话，返回与本代理路由 ID 一致的已完成记录，尝试项的 `provider` 取自 Magpie 的模型名。调用前请确认端口属于可信实例。项目不包含 Magpie 程序，默认状态页只显示 Node 网关自身的记录。
- [cc/](./cc/) 保留工作台的 Rust 适配器源代码。构建方式、职责和第三方许可见 [独立适配器说明](./cc/README.md)。Node 网关和公告板均不会启动它。

在仓库根目录执行 `node --test gateway/test/*.test.mjs`。测试使用随机令牌和模拟回环 HTTP 服务，验证鉴权、别名转发、超时及状态码回退、SSE 逐块交付和中断、状态字段筛选及 Magpie 账本匹配。测试未连接真实云服务或真实 Magpie 实例。
