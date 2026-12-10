# 豆包本地 API（doubao-local-api）

把本机已登录的 **豆包 CLI** 包装成一个只监听 `127.0.0.1` 的 OpenAI 兼容 HTTP 服务。零第三方依赖，只需要 Node.js 18+。

## 前提

- 已安装豆包 CLI：`npm install -g '@bytedance/doubao-cli' --registry=https://registry.npmjs.org/`
- 已登录并验证：`doubao login` → `doubao auth status --verify`
- 当前账号有可用的豆包 CLI 权限

## 启动

```bash
cd D:/Griptape/doubao-local-api
node server.js
# 或 npm start
```

默认 **API 地址（OpenAI SDK 的 `baseURL`）**：`http://127.0.0.1:8787/v1`
控制台页面：`http://127.0.0.1:8787/`（直接打开 `/v1` 会跳转到这里）

## 网页控制台

启动时会**自动打开浏览器**访问 `http://127.0.0.1:8787/`（不想自动打开可设 `NO_BROWSER=1`）。页面提供：

- **连接信息**：服务地址、健康检查地址、CLI 登录状态、模型数量、工作目录，带一键检测/刷新
- **API 密钥**：生成/复制/重命名/启停/删除多个密钥，指定「当前」密钥；由环境变量设置时页面只读
- **快速测试**：选模型、输入消息、直接调用 `/v1/chat/completions` 并显示返回结果

管理接口（无需鉴权，仅本机可访问）：

| 接口 | 说明 |
|---|---|
| `GET /api/info` | 地址、工作目录、密钥来源与数量等运行信息 |
| `GET /api/keys` | 列出全部密钥及当前密钥 ID |
| `POST /api/keys` | 生成新密钥（可带 `{ "label": "备注" }`），自动设为当前 |
| `PATCH /api/keys/:id` | 修改 `{ "label", "enabled", "active" }`：重命名 / 启停 / 设为当前 |
| `DELETE /api/keys/:id` | 删除指定密钥 |
| `DELETE /api/keys` | 清除全部密钥 |
| `GET /api/key` | 旧接口：当前密钥（兼容旧客户端） |
| `POST /api/key` | 旧接口：生成新密钥并设为当前 |
| `DELETE /api/key` | 旧接口：清除全部密钥 |
| `GET /api/cli-status` | 执行 `doubao auth status --verify`，返回登录状态 |

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `8787` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址；不要随便改成 `0.0.0.0` |
| `DOUBAO_WORKDIR` | 启动目录 | CLI 执行任务的工作目录（对应 `-C`） |
| `DOUBAO_MODEL` | 空（CLI 默认） | 默认模型 ID 或名称 |
| `DOUBAO_EFFORT` | 空 | 推理强度：`none/minimal/low/medium/high/xhigh/max` |
| `DOUBAO_PERMISSION_MODE` | `ask_risky` | 权限模式；API 无法回答交互式审批，信任环境可设 `always_allow` |
| `DOUBAO_LOCAL_API_KEY` | 空 | 设置后由环境变量管理一个只读密钥，网页不可修改；不设置则可在网页中生成多个密钥，保存在 `data/keys.json` |
| `NO_BROWSER` | `0` | 设为 `1` 时启动不自动打开网页 |
| `DOUBAO_TIMEOUT_MS` | `600000` | 单次任务超时 |
| `DOUBAO_CLI` | 自动 | 手动指定 CLI 命令路径 |

## 接口

### `GET /health`

```bash
curl http://127.0.0.1:8787/health
```

### `GET /v1/models`

从 `doubao model list --output-format json` 动态读取模型列表。

```bash
curl http://127.0.0.1:8787/v1/models
```

### `POST /v1/chat/completions`

OpenAI SDK 配置示例（把 API 地址填成 baseURL）：

```js
const client = new OpenAI({
  baseURL: 'http://127.0.0.1:8787/v1',
  apiKey: process.env.DOUBAO_LOCAL_API_KEY || '任意值', // 未启用密钥时随意填
});
```

非流式：

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"只回复 OK"}]}'
```

流式（SSE）：

```bash
curl -N http://127.0.0.1:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"stream":true,"messages":[{"role":"user","content":"写一句诗"}]}'
```

返回体包含 `doubao_session_id`。下次请求带上 `"doubao_session_id": "<上次的 id>"`（或请求头 `X-Doubao-Session-Id`）即可续接会话。

可选请求字段：

- `doubao_cwd`：本次任务工作目录，需为已存在目录（也可用请求头 `X-Doubao-Cwd`）
- `doubao_effort`：本次推理强度
- `doubao_session_id`：续接会话

## DeepSeek 模型

当前账号通过 `doubao model list --output-format json` 可见的模型里包含 DeepSeek，直接传 `model` 即可使用，不需要另接 DeepSeek API：

- `person-deepseek-v4-1-flash-261017` — DeepSeek V4.1 Flash
- `person-deepseek-v4-pro-ga-260813` — DeepSeek V4 Pro

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"person-deepseek-v4-1-flash-261017","messages":[{"role":"user","content":"你好"}]}'
```

想全局默认走 DeepSeek，启动时设置：

```bash
DOUBAO_MODEL=person-deepseek-v4-1-flash-261017 node server.js
```

模型 ID 会随账号和 CLI 版本变化，以 `/v1/models` 实际返回为准。名称（如 `DeepSeek V4 Pro`）也可作为 `--model` 值，前提是能唯一匹配。

## 实现说明

- 提示词写入 `0600` 临时文件，通过 `doubao -p -` 的标准输入传入；不放在 argv 里，避免长度限制和进程列表泄露。
- `--output-format json` 取最后一个 `type: "result"` 帧的 `result.content`；`stream=true` 时用 `stream-json` 的 `content_block_delta` 逐块转发。
- 请求串行执行，避免同一账号多个 CLI 实例冲突。
- 只绑定本机回环地址；如需局域网访问，请自行加鉴权和 TLS，不要直接暴露。
