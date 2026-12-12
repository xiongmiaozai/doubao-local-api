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

## 打包成单个 exe

用 Node 官方的 SEA（Single Executable Application）能力，把 `server.js`、网页控制台和 Node 运行时打进一个 exe，双击即可运行：

```bash
node build-exe.js          # 或双击 build-exe.cmd
```

产物是 `dist/doubao-api.exe`（约 83 MB，Windows x64）。首次运行需要联网下载一次 `postject` 用于注入。

- exe **自带 Node 运行时**，目标机器无需安装 Node.js 即可启动服务
- 网页控制台（`public/index.html`）已内嵌，删掉 `public/` 目录也能打开控制台
- 数据目录跟着 exe 走：首次启动会在 **exe 同目录**创建 `data/keys.json`。想沿用旧密钥，把原来的 `data/` 拷到 exe 旁边即可
- 环境变量用法与源码运行完全一致：`set PORT=9000 && doubao-api.exe`；双击则使用默认 `127.0.0.1:8787` 并自动打开控制台

**仍需单独准备的部分**：豆包 CLI 不在 exe 里。目标机器要先 `npm install -g '@bytedance/doubao-cli'` 并 `doubao login` 完成登录，而且 CLI 自身是 Node 程序，`PATH` 里必须有 `node.exe`（打包版启动时会用 `where node.exe` 自动定位；也可用 `DOUBAO_NODE` 指定）。

### 能不能只把 dist 文件夹发给别人用？

不能直接可用。`dist/` 里只有**服务本体**，缺两样东西：

| 依赖 | 在哪 | 能否随文件夹带走 |
|---|---|---|
| 服务 + 网页控制台 + Node 运行时 | `dist/doubao-api.exe`（83 MB） | 能 |
| 豆包 CLI（`@bytedance/doubao-cli`） | 全局 npm 目录，本体在 `%LOCALAPPDATA%\doubao_cli`（约 1.5 GB） | 不宜：体积太大，且随 CLI 更新失效 |
| 豆包账号登录态 | `%LOCALAPPDATA%\doubao_cli`（与账号/设备绑定） | 不能：复制登录态等于共享账号，也有安全风险 |

所以对方机器至少要满足：装了 Node.js → 装了豆包 CLI → 用自己的账号 `doubao login`。三条齐了，双击 exe 就能用；缺 CLI 时服务仍能启动、控制台能打开，但对话接口会返回明确提示「未找到豆包 CLI」。启动日志里也会打印同样的警告。

如果你的目标是「对方什么都不装」，正确的做法不是在 exe 里塞 CLI，而是把这套服务部署在**你自己的机器**上（见下面「公网部署」），让对方拿 API 地址和密钥调你的接口。

exe 未做代码签名，首次运行可能被 SmartScreen/杀软拦一下，选择“仍要运行”即可。SEA 只是把 JS 打进二进制，源码可被提取，不要把密钥写进代码。

## 网页控制台

启动时会**自动打开浏览器**访问 `http://127.0.0.1:8787/`（不想自动打开可设 `NO_BROWSER=1`）。页面为单页控制台，左侧导航分五个区域：

- **概览**：服务开关、运行时长、模型 / 密钥 / 请求数指标、接入代码片段（cURL / Python / Node，可一键复制）、服务信息与最近请求
- **模型**：CLI 返回的模型卡片，支持搜索与「重新拉取」（列表缓存 60 秒）
- **API 密钥**：生成/复制/重命名/启停/删除多个密钥，指定「当前」密钥；由环境变量设置时页面只读
- **对话测试**：气泡式对话，支持流式输出、切换模型、显示耗时
- **运行日志**：服务端进程输出（内存最多 500 条），可按级别过滤、清空

顶栏的 **停止服务 / 启动服务 / 重启** 直接控制服务生命周期：

| 操作 | 行为 |
|---|---|
| 停止服务 | 软停止：进程保留、控制台可用，`/v1/*` 返回 503，随时可再启动 |
| 启动服务 | 恢复接受 `/v1/*` 请求 |
| 重启 | 结束当前进程并自动拉起新进程（端口不变） |
| 退出进程（侧栏） | 彻底结束进程；需重新双击 `start-api.cmd` / exe 才能恢复 |

管理接口（无需鉴权，仅本机可访问）：

| 接口 | 说明 |
|---|---|
| `GET /api/info` | 地址、工作目录、密钥来源与数量等运行信息 |
| `GET /api/lifecycle` | 运行状态、PID、启动时间、端口、版本 |
| `POST /api/lifecycle/stop` | 软停止服务（进程保留） |
| `POST /api/lifecycle/start` | 恢复服务 |
| `POST /api/lifecycle/restart` | 重启服务（拉起新进程） |
| `POST /api/lifecycle/shutdown` | 退出进程 |
| `GET /api/stats` | 请求计数、平均耗时、最近 50 条请求 |
| `GET /api/logs` | 内存日志，支持 `?since=<id>&level=info\|warn\|error` |
| `DELETE /api/logs` | 清空内存日志 |
| `GET /api/keys` | 列出全部密钥及当前密钥 ID |
| `POST /api/keys` | 生成新密钥（可带 `{ "label": "备注" }`），自动设为当前 |
| `PATCH /api/keys/:id` | 修改 `{ "label", "enabled", "active" }`：重命名 / 启停 / 设为当前 |
| `DELETE /api/keys/:id` | 删除指定密钥 |
| `DELETE /api/keys` | 清除全部密钥 |
| `GET /api/key` | 旧接口：当前密钥（兼容旧客户端） |
| `POST /api/key` | 旧接口：生成新密钥并设为当前 |
| `DELETE /api/key` | 旧接口：清除全部密钥 |
| `GET /api/cli-status` | 执行 `doubao auth status --verify`，返回登录状态 |
| `POST /api/check-payload` | 提示词长度预检：传入与 chat 相同的请求体，返回总字符数、每条消息占比、是否超过 CLI 的 262144 上限 |
| `GET /api/providers` | 上游 CLI 列表：可执行路径、是否可用、默认上游、`provider/model` 路由说明 |
| `GET /api/media` | 媒体上游（即梦 CLI）状态：版本、授权、画布 ID、模型、积分上限、各队列任务数 |
| `POST /api/media/login` | 发起即梦授权，返回可在浏览器打开的授权链接 |
| `POST /api/media/project` | 当前账号下没有画布时，创建一个并设为当前画布 |
| `GET /api/media/voices` | TTS 可用音色清单（`voice-id` 是数字 int64，不是名字）。缓存 5 分钟 |
| `GET /api/media/models?type=video\|audio\|image` | 即梦模型目录，含各自支持的时长、比例、数量上限。缓存 5 分钟 |

密钥保存在 `%USERPROFILE%\.doubao-local-api\keys.json`（可用 `DOUBAO_DATA_DIR` 覆盖），源码运行与打包 exe 共用同一份。

### 控制台（新版为默认，`/`）

`public/console-v2.html` 是重新设计的控制台，**自 1.10.0 起作为默认首页**，`http://127.0.0.1:8787/` 直接打开，设计说明见 `design/DESIGN-SYSTEM.md`。

- 旧版控制台保留在 `/classic`，随时可对照与回滚；`/v2` 已成 302 重定向到 `/`，老书签不失效
- 源码方式运行（`node server.js`）直接生效；打包 exe 需重新执行 `node build-exe.js`
- 页面已作为 SEA asset 内嵌（见 `sea-config.json` 的 `assets`），exe 在没有 `public/` 目录的机器上也能打开新版控制台
- `public/console-v2.html` 缺失或未内嵌时，`/` 自动回落到旧控制台，不会白屏
- 对接的是同一套接口，没有新增后端依赖；连不上服务时进入带黄条提示的演示模式

### CLI 检测与一键安装（`/`「能力 → 上游」）

本机没装豆包 CLI 时，控制台会直接给出安装入口，不需要用户去开终端。

```bash
# 上游页数据：通道占用 + 路由 + 上游状态，一次拿全（纯内存读，不起子进程）
curl http://127.0.0.1:8787/api/upstream

# 只读检测：不起子进程、不联网，只读文件系统
curl http://127.0.0.1:8787/api/cli/detect

# 开始安装（长任务）：立刻返回 job id，随后轮询日志
curl -X POST http://127.0.0.1:8787/api/cli/install \
  -H 'Content-Type: application/json' \
  -d '{"registry":"https://registry.npmmirror.com"}'   # registry 可省略

curl http://127.0.0.1:8787/api/cli/install/<jobId>     # {state, log, code, error}
curl -X DELETE http://127.0.0.1:8787/api/cli/install   # 取消 / 收起已结束的日志
```

检测结果分三态，因为失败原因完全不同：

| `state` | 含义 | 下一步 |
|---|---|---|
| `ready` | npm 包与原生运行时都在 | 检查登录态（`doubao login`） |
| `broken` | npm 包在，`%LOCALAPPDATA%\doubao_cli\app\current\doubao.exe` 缺失 | 重跑安装（postinstall 断网会停在这一步） |
| `missing` | 两样都没有 | 一键安装 |

约束与边界：

- 安装只允许**本机**发起（`POST/DELETE` 校验 `isLoopback`），局域网设备只能看状态——否则同网段任何设备都能往这台机器写全局 npm 包
- `PUBLIC_MODE=1` 下 `/api/*` 整体不可用，本功能随之关闭
- `/api/upstream` 的 `lanes` 与 `enqueueFor(key)` 一一对应，共 7 条独立串行队列；`active` 非空即该通道正在执行，前端据此点亮卡片（空闲时不占位置）
- 控制台进入「能力 → 上游」时会**自动检查一次登录态**（约 1-2 秒，走 CLI 串行队列）；`state` 为 `logged-in` / `logged-out` / `error` 三种，`error` 表示命令没跑起来而不是没登录
- 装完会清掉进程内缓存的 CLI 路径，**不需要重启服务**；但 `doubao login` 仍然要用户自己完成一次（登录态在 CLI 本地保存）
- 安装子进程会**摘掉 `NODE_OPTIONS`**：宿主注入的 `--require` shim 会让 npm 在启动阶段静默退出（表现为「退出码 5、零输出」）
- 单次安装有 10 分钟看门狗，取消按进程树 kill（`taskkill /T`），避免 postinstall 变成孤儿进程继续占文件锁
- 已通过 `DOUBAO_CLI` 指定 CLI 路径时禁止安装（会改不动指定路径），接口返回 `can_install:false` 并说明原因

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `8787` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址；不要随便改成 `0.0.0.0` |
| `DOUBAO_WORKDIR` | 启动目录 | CLI 执行任务的工作目录（对应 `-C`） |
| `DOUBAO_MODEL` | 空（CLI 默认） | 默认模型 ID 或名称 |
| `DOUBAO_EFFORT` | 空 | 推理强度：`none/minimal/low/medium/high/xhigh/max` |
| `DOUBAO_PERMISSION_MODE` | `ask_risky` | 权限模式；API 无法回答交互式审批，信任环境可设 `always_allow` |
| `DOUBAO_LOCAL_API_KEY` | 空 | 设置后由环境变量管理一个只读密钥，网页不可修改；不设置则可在网页中生成多个密钥，保存在 `%USERPROFILE%\.doubao-local-api\keys.json` |
| `DOUBAO_REQUIRE_AUTH` | `0` | 设为 `1` 时连本机（127.0.0.1）请求也强制校验 API Key；默认策略见下方「鉴权策略」 |
| `DOUBAO_DATA_DIR` | `%USERPROFILE%\.doubao-local-api` | 密钥库所在目录，源码运行与打包 exe 共用 |
| `PUBLIC_MODE` | `0` | 设为 `1` 启用公网严格模式：强制 API Key、禁用网页控制台和全部 `/api/*` 管理接口、忽略客户端指定的工作目录、关闭通配 CORS、限流、缩短超时、健康检查只返回 `{"ok":true}` |
| `DOUBAO_PUBLIC_RPM` | `20` | 公网模式下每 IP 每分钟允许的请求数；设为 `0` 表示不限流（不推荐） |
| `DOUBAO_TRUST_PROXY` | `0` | 设为 `1` 时信任反向代理传来的 `X-Forwarded-For` 用于限流；只有在确认请求必经你自己的代理时才开启 |
| `NO_BROWSER` | `0` | 设为 `1` 时启动不自动打开网页；`PUBLIC_MODE=1` 时自动视为 `1` |
| `DOUBAO_TIMEOUT_MS` | `0`（不限制） | 单次对话总超时；`0` 表示一直跑到上游自己结束 |
| `DOUBAO_SIMPLE_TIMEOUT_MS` | `0`（不限制） | 列模型、查登录态这类轻量命令的超时 |
| `DOUBAO_STREAM_IDLE_MS` | `0`（不限制） | 流式请求连续多久无输出判定卡死；`0` 表示不检测 |
| `DOUBAO_REASONING_DEFAULT` | `0` | 设为 `1` 时所有请求默认开启思考通道（见「思考过程」） |
| `DOUBAO_REASONING_FIELD` | `reasoning_content` | 思考内容的字段名，可改为 `reasoning` |
| `DOUBAO_MAX_PROMPT_CHARS` | `262144` | 提示词字符上限。CLI 按 UTF-16 码元计数，超限会在本地 13ms 内返回 `message_too_long`，网关提前拦成 413 |
| `DREAMINA_CANVAS_BIN` | 自动探测 | 即梦 CLI 路径。默认从 `%LOCALAPPDATA%\Doubao\User Data\Default\connector_runtime\artifacts` 和 `PATH` 里找 |
| `DOUBAO_MEDIA_PROJECT` | 空 | 指定即梦画布 ID；为空时用 `canvas current` 返回的当前画布 |
| `DOUBAO_IMAGE_PROVIDER` | `doubao` | 图片上游：`doubao`（CLI 内置 image_gen）或 `dreamina`（即梦 CLI）。请求体 `provider` 可单次覆盖 |
| `DOUBAO_IMAGE_TIMEOUT_MS` | `300000` | 豆包出图超时。实测单张 38–60 秒，`n=2` 约 58 秒；给足余量但必须有上限，否则卡住的出图会占死队列 |
| `DOUBAO_IMAGE_MAX_BYTES` | `41943040` | 单张图片下载体积上限（40 MiB），超过返回 413 `media_too_large` |
| `DOUBAO_IMAGE_MODEL` | `seedream_5.5` | 仅即梦通道使用的图片模型，可被请求体 `model` 覆盖 |
| `DOUBAO_MEDIA_CREDIT_CEILING` | `30` | 单次生成的积分上限（`--credit-ceiling`）；报价超过它会在扣分前停止。设为 0 表示不设限 |
| `DOUBAO_MEDIA_TIMEOUT_MS` | `180000` | 单张图片生成的总超时，与对话超时策略分开，避免长任务卡死队列 |
| `DOUBAO_VIDEO_MODEL` | 空（CLI 默认） | 视频默认模型；留空时由 CLI 按 `model ls --type video` 自行决定 |
| `DOUBAO_VIDEO_TIMEOUT_MS` | `600000` | 视频任务看门狗，默认 10 分钟。`--wait` 的上限会自动比它少 20 秒，让 CLI 先返回超时而不是被硬杀 |
| `DOUBAO_AUDIO_TIMEOUT_MS` | `180000` | TTS 与音乐单次生成超时 |
| `DOUBAO_TTS_MODEL` | 空 | TTS 默认模型；为空时 CLI 用内置默认音色模型 |
| `DOUBAO_TTS_VOICE` | 空 | TTS 默认音色 ID，**必须是数字**（如 `1001`），列表见 `GET /api/media/voices` |
| `DOUBAO_TTS_SCENARIO` | 空 | TTS 场景：`text-reading`（朗读）/ `omni-dubbing`（全能配音）。**只能在同时有 model 时传**，否则 CLI 本地校验会拒绝 |
| `DOUBAO_MUSIC_MODEL` | 空 | 音乐生成默认模型，列表见 `GET /api/media/models?type=audio` |
| `DOUBAO_CLI` | 自动 | 手动指定 CLI 命令路径 |
| `DOUBAO_NODE` | 自动 | 打包成 exe 后，手动指定用来运行豆包 CLI 的 `node.exe` 路径 |

## 鉴权策略

默认是「本机免鉴权、外部需密钥」：

| 来源 | 无密钥 | 带错误密钥 | 带正确密钥 |
|---|---|---|---|
| 本机 `127.0.0.1` / `::1` | ✅ 放行 | ✅ 放行 | ✅ 放行 |
| 局域网 / 外网 | ❌ 401 | ❌ 401 | ✅ 放行 |

三种模式由环境变量切换：

| 模式 | 触发条件 | 行为 |
|---|---|---|
| `local-bypass` | 默认 | 本机免鉴权，外部来源校验密钥 |
| `always` | `DOUBAO_REQUIRE_AUTH=1` | 全部来源（含本机）都校验密钥 |
| `public` | `PUBLIC_MODE=1` | 全部校验，同时禁用控制台与管理接口 |

判断「是否本机」只看 TCP 连接的对端地址，**不信任 `X-Forwarded-For`**（可伪造）。因此：
- 想让局域网其他设备使用，需 `HOST=0.0.0.0` 启动，它们必须带 API Key
- 经过反向代理时，对端地址是代理本身（通常是 127.0.0.1），会命中「本机放行」；这种场景应当开 `PUBLIC_MODE=1`

「本机放行」的意义：自己电脑上的客户端（Griptape Nodes、Cherry Studio 等）不用填密钥就能直连，而同一局域网里别人访问时仍要过密钥校验。

### 手机 / 局域网设备接入

手机连不上时，先确认服务监听的是 `0.0.0.0` 而不是 `127.0.0.1`：

```bash
netstat -ano | findstr :8787
# 0.0.0.0:8787  → 可以局域网访问
# 127.0.0.1:8787 → 只有本机能访问，手机必然连不上
```

启动方式（`dist/start-api.cmd` 默认已带上 `HOST=0.0.0.0`）：

```bash
set HOST=0.0.0.0 && doubao-api.exe
```

手机端填写：

| 配置项 | 值 |
|---|---|
| Base URL / 接口地址 | `http://<电脑局域网IP>:8787/v1`（如 `http://192.168.31.161:8787/v1`） |
| API Key | `keys.json` 里任意一把启用的密钥 |

排查顺序：

1. 手机和电脑必须连同一个 Wi-Fi（同一网段，如都在 `192.168.31.x`）
2. 电脑 IP 用 `ipconfig` 确认，DHCP 环境可能变化
3. Windows 防火墙需放行 8787 入站（首次启动弹窗选「允许」，或手动放行）
4. 路由器若开启「AP 隔离 / 客户端隔离」，设备之间无法互访，需在路由器关闭
5. 手机浏览器先打开 `http://<电脑IP>:8787/health`，能返回 `{"ok":true}` 才说明网络通了

## 多上游（provider）

服务本体（`/v1/*`、SSE 封装、鉴权、密钥库、限流、日志、生命周期、控制台）跟具体是哪个 CLI 无关。
跟 CLI 强绑定的部分全部收在一个 provider 对象里，所以加一个新 CLI 只要加一个对象，上层代码不用改。

### model 路由

`model` 字段支持 `provider/model` 前缀：

```bash
# 走默认 provider
-d '{"model":"seed-lite-7b", ...}'

# 显式指定 provider
-d '{"model":"doubao/seed-lite-7b", ...}'
```

不带前缀时走默认 provider（`DOUBAO_PROVIDER`，默认 `doubao`），老的调用方零改动。
`/v1/models` 返回的 `owned_by` 就是 provider 的 id。

会话字段同理带 provider 前缀：豆包是 `doubao_session_id`，换成别的 provider 就是 `<id>_session_id`。

### 当前支持

| id | CLI | 状态 |
|---|---|---|
| `doubao` | `@bytedance/doubao-cli` | 可用 |

`GET /api/providers` 能看到每个 provider 的可执行路径、是否已安装、是否为默认，`/api/info` 里也已经带上这份列表。

### 加一个新 CLI

在 `server.js` 的 provider 区加一个对象，注册进 `PROVIDERS` 即可：

```js
const myProvider = {
  id: 'mycli',
  label: 'My CLI',
  installHint: '未找到 My CLI：请先 npm i -g my-cli 并登录',

  bin() { /* → { command, prefixArgs, shell, quoteArgs } */ },
  available() { /* CLI 是否装好 */ },
  chatArgs({ cwd, format, model, effort, sessionId }) { /* → 参数数组 */ },
  parseLine(line) { /* 单行 JSON 帧，非 JSON 返回 null */ },
  deltaText(frame) { /* 流式增量文本，没有返回 '' */ },
  frameText(frame) { /* 结果正文 */ },
  frameSessionId(frame) { /* 会话 id */ },
  modelsArgs() { /* 列模型参数 */ },
  parseModels(raw) { /* 原始输出 → 模型数组 */ },
  authArgs() { /* 检查登录态参数 */ },
};

PROVIDERS[myProvider.id] = myProvider;
```

能直接对上的参考：`claude -p --output-format stream-json`、`codex exec --json`、`gemini -p --output-format json`。
豆包 CLI 的 headless 参数跟这几个基本同构，所以适配层改动很小。

### 为什么写在同一个文件里

打包走 Node SEA 单可执行文件，`sea-config.json` 只认一个 `main`，运行时不支持 `require('./xxx.js')`。
拆成 `providers/` 子目录后 exe 里会直接加载失败，所以 provider 层保持单文件 + 注册表。

### 并发

每个 provider 一条串行队列（同一个 CLI 账号一般只有一个活跃实例），不同 provider 互不阻塞。
`/health` 里的 `queue_mode: per-provider` 表示当前是这个模型。

### 三个已知限制

1. **登录态各自独立**：每接一个 CLI 就多一套 `xxx login`，token 各自过期。统一的是入口，不是账号。
2. **会话不通用**：豆包有 `--resume`，各家会话语义不同。当前策略是把整段 messages 压成一段文本重发（`messagesToPrompt`），最可移植但 token 消耗更高。
3. **打包不含 CLI**：CLI 是外部依赖，exe 只是壳，目标机需要先装好对应 CLI 并登录。

## 媒体生成：图片 / 视频 / 音频

图片默认走**豆包 CLI 内置的 `image_gen`**（`DOUBAO_IMAGE_PROVIDER=doubao`）：

CLI 的 `-p` 非交互跑完 image_gen 后，助手正文里会带一条 `aka.doubaocdn.com` 短链，
GET 该短链会 302 到签名 CDN 地址（有效期数月）。网关的做法是：用输出契约
（`IMAGE: <url>`）让模型把链接吐成固定格式 → 正则兜底提取 → 解析短链 → 下载转存到
`MEDIA_DIR` → 按 `/media/<文件名>` 提供。这样调用方拿到的始终是自己域名下的稳定地址，
不受 CDN 短链过期影响。

实测：单张 38–60 秒，`n=2` 约 58 秒（两张都拿到），返回 1536×1536 PNG。

视频与音频仍走即梦官方 CLI（`dreamina-canvas`，随豆包桌面端下发到 `connector_runtime`）：
它支持 `--non-interactive --format json`，能把「提交 → 等待 → 下载」串成一条可编程链路。
图片也可以显式切回即梦：请求体传 `provider:"dreamina"`，或设 `DOUBAO_IMAGE_PROVIDER=dreamina`。

| 能力 | 接口 | 形态 |
|---|---|---|
| 文生图 / 图生图 | `POST /v1/images/generations`、`/v1/images/edits` | 同步 |
| 文生视频 / 首尾帧 / 多模态 | `POST /v1/videos` + `GET /v1/videos/{id}` | **异步** |
| 语音合成 TTS | `POST /v1/audio/speech` | 同步，返回音频字节 |
| 音乐生成 | `POST /v1/audio/music` + `GET /v1/jobs/{id}` | **异步** |

### `POST /v1/images/generations`

```bash
curl http://127.0.0.1:8787/v1/images/generations \
  -H "Content-Type: application/json" \
  -d '{"prompt":"一只橘猫坐在窗台上，暖光","size":"1024x1024","n":1}'
```

响应（OpenAI 兼容）：

```json
{
  "created": 1765530000,
  "data": [{ "url": "http://127.0.0.1:8787/media/img_1765530_1.png", "revised_prompt": "…" }],
  "model": "doubao-image_gen",
  "provider": "doubao",
  "requested": 1,
  "returned": 1,
  "elapsed_ms": 38925,
  "files": [{ "name": "img_1765530_1.png", "mime": "image/png", "bytes": 3456136 }]
}
```

| 字段 | 说明 |
|---|---|
| `prompt` | 必填，原样放进出图提示词 |
| `provider` | `doubao`（默认，CLI 内置 image_gen）或 `dreamina`（即梦 CLI） |
| `model` | 仅即梦通道使用；豆包通道忽略（`--model` 是对话模型，传进去会被 CLI 拒绝） |
| `size` | 写成 `1024x1024` 这类像素尺寸，直接进提示词做构图约束。实测返回 1536×1536 |
| `n` | 1–4，超过会截断到 4；实际能拿到几张由上游决定，看 `returned` |
| `response_format` | `url`（默认，指向 `/media/`）或 `b64_json` |
| `dry_run` | `true` 时只返回拼好的提示词，不调用模型、不消耗额度 |
| `elapsed_ms` | 本次真实耗时，便于调用方设超时 |

注意 `n > 1` 在豆包通道是**一次请求里要求出多张**，比逐张调用省时间但不保证每张都存在；
返回数量以 `returned` 为准。

### `POST /v1/images/edits`

```bash
curl http://127.0.0.1:8787/v1/images/edits \
  -H "Content-Type: application/json" \
  -d '{"prompt":"改成水彩风格","image":"https://example.com/cat.png"}'
```

`image` 需要是**公网可访问**的 http(s) URL（CLI 用 `--ref uri:` 直接引用）。
`data:` URI 和本地文件暂不支持——那需要先 `resource upload` 换资源 ID，后续版本再补。

### `POST /v1/videos`（异步）

视频要几分钟，HTTP 连接等不起，所以提交只返回任务，产物靠轮询拿：

```bash
# 1. 提交：立刻返回 202 + job
curl -X POST http://127.0.0.1:8787/v1/videos \
  -H "Content-Type: application/json" \
  -d '{"prompt":"雨夜霓虹街头的橘猫缓缓回头","size":"1280x720","duration":5}'

# 2. 轮询（status: queued → running → succeeded）
curl http://127.0.0.1:8787/v1/videos/vid_xxxxxx
# → {"status":"succeeded","url":"http://…/media/vid_xxx.mp4","files":[…]}

# 3. 取消（kill 子进程，队列中未开始的任务直接跳过）
curl -X DELETE http://127.0.0.1:8787/v1/videos/vid_xxxxxx
```

| 字段 | 说明 |
|---|---|
| `prompt` | 必填 |
| `mode` | `t2v`（文生）/ `first_last_frame`（首尾帧）/ `m2v`（多模态）。省略时按有无参考图自动选：有 `image` 就用 `first_last_frame` |
| `image` | 首帧，公网 http(s) URL；也接受数组。给 `last_frame` 时是第二帧 |
| `duration` | 5–30 的整数秒（Seedance 限制）。省略交给模型选 |
| `size` / `ratio` | 映射成 `--ratio`，如 `1280x720` → `16:9` |
| `resolution` | `720P` / `1080P`，省略由模型定 |
| `n` | 数量，上限收在 4 |
| `dry_run` | 只做本地校验并返回拼好的命令 |

进度说明：任务受理后 `progress` 会跳到 35（从 `--emit-accepted` 的受理回执里拿到
`node_id`），产物下载阶段到 80，完成才是 100。也就是说 `running` 期间能确认
「上游确实接单了」，而不是干等。

### `POST /v1/audio/speech`（同步返回音频字节）

```bash
# 默认直接返回 audio/mpeg 字节，可直接 > out.mp3
curl -X POST http://127.0.0.1:8787/v1/audio/speech \
  -H "Content-Type: application/json" \
  -d '{"input":"你好，这是一段测试语音。","voice":"1001"}' -o out.mp3

# 想要可分享 URL 就传 response_format: "json"
curl -X POST http://127.0.0.1:8787/v1/audio/speech \
  -H "Content-Type: application/json" \
  -d '{"input":"你好","voice":"1001","response_format":"json"}'
```

| 字段 | 说明 |
|---|---|
| `input` | 必填，要朗读的文本 |
| `voice` | 音色 ID，**必须是数字 int64**（如 `1001`）。传名字会被本地校验拒掉，所以网关提前返回 400 并给出 `voices_url` |
| `model` | 可选，覆盖 `DOUBAO_TTS_MODEL` |
| `scenario` | `text-reading` / `omni-dubbing`。**只有同时给了 `model` 才会传**，否则 CLI 会报「scenario configuration does not include a non-empty model」 |

二进制响应会带一个 `X-Media-Url` 头，指向落盘后的 `/media/tts_xxx.mp3`，方便二次分发。

### `POST /v1/audio/music`（异步）

```bash
curl -X POST http://127.0.0.1:8787/v1/audio/music \
  -H "Content-Type: application/json" \
  -d '{"prompt":"轻快的钢琴，适合片头","model":"<models?type=audio 里的 id>","duration":30}'
curl http://127.0.0.1:8787/v1/jobs/mus_xxxxxx
```

`model` 必填（CLI 的规定），不知道填什么就先查 `GET /api/media/models?type=audio`。

### 任务查询

视频和音乐共用一套 id 空间：

| 接口 | 说明 |
|---|---|
| `GET /v1/jobs` | 最近 50 个任务（视频+音乐） |
| `GET /v1/jobs/{id}` | 单个任务 |
| `DELETE /v1/jobs/{id}` | 取消任务 |
| `GET /v1/videos` / `GET /v1/videos/{id}` / `DELETE /v1/videos/{id}` | 视频专用别名 |

任务状态只存在内存里，进程重启就丢——**产物文件已经落盘**，丢的只是「过程态」。
需要断点续跑的场景，请直接记 `node_id` 与 `/media/` 下的文件名。

### dry_run 的语义

`dry_run: true` 不只是把命令拼出来给你看，而是**真的把这条命令交给 CLI 跑一遍
`--dry-run`**（本地校验，不联网、不写草稿、不报价、不扣积分），所以响应里的
`validation.validated` 表示上游确实认可这组参数：

```json
{
  "dry_run": true,
  "command": ["…dreamina-canvas.exe", "node", "create", "video", "…"],
  "validation": {
    "validated": true,
    "plan": { "generation": { "mode": "t2v", "ratio": "16:9", "durationSeconds": 5 } },
    "unverified": ["authentication", "project_access", "model_specification", "credit_quote"]
  }
}
```

`unverified` 是诚实清单：这些项要到真正提交时才会被检查（授权、画布、模型是否存在、
积分够不够）。

### 首次使用：授权与画布（只有即梦通道需要）

走默认的豆包通道时**不需要授权、不需要画布**，只要 CLI 已登录（`GET /api/cli-status` 显示
「登录成功」）。下面这套只在把图片切到 `provider:"dreamina"`，或要跑视频/音频时才需要。

```bash
# 1. 发起授权，拿到链接后在浏览器确认（授权态由即梦 CLI 自己持久化）
curl -X POST http://127.0.0.1:8787/api/media/login

# 2. 复检
curl http://127.0.0.1:8787/api/media
# → {"available":true,"authorized":true,"project_id":"…"}

# 3. 账号下没有画布时创建一个并设为当前（只需要一次）
curl -X POST http://127.0.0.1:8787/api/media/project

# 4. 生成
curl http://127.0.0.1:8787/v1/images/generations -H "Content-Type: application/json" \
  -d '{"prompt":"赛博朋克风格的城市夜景"}'
```

授权链接是设备码流程，**有效期约 10 分钟**，过期就再 POST 一次 `/api/media/login`。

### 错误与边界

| 状况 | 返回 |
|---|---|
| 未授权 | 401 `media_unauthorized`，带 `login_url` 与 `login_method` |
| 没有画布 | 409 `media_project_missing`，提示建画布的命令 |
| 报价超过积分上限 | 402 `credit_approval_required`，不扣积分（调大 `DOUBAO_MEDIA_CREDIT_CEILING` 后重启） |
| 生成超时 | 504 `media_timeout`。图片看 `DOUBAO_MEDIA_TIMEOUT_MS`，视频看 `DOUBAO_VIDEO_TIMEOUT_MS` |
| 找不到即梦 CLI | 503 `media_cli_missing`，可用 `DREAMINA_CANVAS_BIN` 指定 |
| 参数不合法 | 400 `invalid_request_error`（duration 越界、本地图片路径、t2v 带图、非数字音色、缺 model 等） |
| 异步任务失败 | 轮询结果里 `status: failed` + `error.message` / `error.cli_output`，HTTP 层面提交请求早就 202 了 |
| 未知任务 ID | 404 `not_found` |
| 产物文件 | `GET /media/<文件名>`，支持 Range（视频可拖动进度条）；`PUBLIC_MODE=1` 下不暴露 |

队列按用途拆成三条：对话走 `doubao`，图片/TTS 走 `dreamina`，视频走 `dreamina-video`，
音乐走 `dreamina-audio`。一个 5 分钟的视频不会把并发的图片请求堵在后面。
超时也各自独立计算。

## 接口

### `GET /health`

```bash
curl http://127.0.0.1:8787/health
```

### `GET /v1/models`

对话模型从 `doubao model list --output-format json` 动态读取（缓存 60 秒）；末尾追加**网关注册的媒体模型**。

```bash
curl http://127.0.0.1:8787/v1/models
```

媒体模型不是 CLI 的对话模型，也不能透传 `--model`：它们是对外的「能力入口」，用来让客户端像选模型一样选到图片/视频/音频，并由网关翻译成对应端点。

| 模型 ID | 能力 | 端点 |
|---|---|---|
| `doubao-image` | `image.generation` | `POST /v1/images/generations` |
| `doubao-image-edit` | `image.edit` | `POST /v1/images/generations` |
| `doubao-video` | `video.generation` | `POST /v1/videos` |
| `doubao-tts` | `audio.speech` | `POST /v1/audio/speech` |
| `doubao-music` | `audio.music` | `POST /v1/audio/music` |

每条会带 `capability` / `modality` / `endpoint` 三个额外字段，便于客户端区分。行为约定：

- `model` 传媒体模型 → 对应端点正常工作，响应里 `model` 回填成该 ID；
- `model` 传**跨能力**的媒体模型（例如图片端点传 `doubao-video`）→ `400 model_capability_mismatch`，并给出正确端点与该端点接受的模型清单 `expected_models`；
- 把媒体模型发给 `/v1/chat/completions` → `400 model_not_chat`，`hint` 指向应使用的端点；
- `seedream_5.5` 这类底层模型名按图片能力处理（豆包通道仍由 `image_gen` 决定实际模型）。

ID 可用 `DOUBAO_IMAGE_MODEL_ID` / `DOUBAO_IMAGE_EDIT_MODEL_ID` / `DOUBAO_VIDEO_MODEL_ID` / `DOUBAO_TTS_MODEL_ID` / `DOUBAO_MUSIC_MODEL_ID` 改名。`GET /api/media/models?type=image|video|audio` 在豆包通道直接返回这份注册表，不需要即梦授权。

#### 数字 id 改名为可读 id

CLI 返回的对话模型里有两条 `id` 是纯数字（字节内部编号），直接写既难读又容易让人以为解析出错。网关把它们改名后对外暴露，数字本身降级成别名：

| 上游 id | 对外 id | 名称 | 别名（仍可用） |
|---|---|---|---|
| `9` | `auto` | Auto（默认自动选路） | `9`、`doubao-auto` |
| `4` | `doubao-2-1-turbo` | Doubao 2.1 Turbo | `4`、`doubao-turbo` |

`/v1/models` 里这两条会带三个额外字段：`id`（可读名）、`upstream_id`（原始数字）、`aliases`（其它可用写法）。改名只发生在网关层：任何写法都会先翻译成上游 id 再交给 CLI，`--model` 透传的永远是 `9` / `4`。响应里的 `model` 会回填**调用方写的那个名字**，方便对照日志：

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","messages":[{"role":"user","content":"只回复：收到"}]}'
# -> {"model":"auto", ...}
```

`auto` / `9` / `doubao-auto` 三种写法等价，响应各自回填各自的原写法。改名不额外占用列表条目，老的数字 id 也不会失效。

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
- `reasoning`：开启思考通道（见下节）

#### 第三方客户端里 model 该填什么

OpenAI 协议强制带 `model` 字段，主流客户端（Cherry Studio、ChatBox、NextChat、Continue 等）新建供应商时都要你手填一个名字。**名字必须来自 `GET /v1/models`**，否则豆包侧会直接失败：

- 省事就填 `auto`（豆包自动选，和你用 CLI 默认行为一致）
- 指定模型填 `doubao-2-1-turbo` 或某个 `person-*`（如 `person-deepseek-v4-1-flash-261017`）
- 别名等价：`9` = `auto` = `doubao-auto`；`4` = `doubao-2-1-turbo` = `doubao-turbo`；也支持 `doubao/auto` 这种带 provider 前缀的写法
- 媒体模型（`doubao-image` / `doubao-video` / `doubao-tts` / `doubao-music`）**不能**用在 `/v1/chat/completions`，会返回 `model_not_chat` 并告诉你该打哪个端点

**「测试连接」通过 ≠ 能对话。** 大多数客户端的连通性测试只发一次 `GET /v1/models`（或甚至只探 TCP），这条路径不启动 CLI 子进程，所以你看到的是 200 和一堆模型 id；真正发消息才会拉起 `doubao` 子进程。名字写错时，CLI 只会以退出码 2 结束、日志里一行 `cli_task_failed`，界面上就表现为「测试通过、一聊就报错」。

自 v1.10.0 起，网关会在把请求交给 CLI 之前用模型清单拦一道，未知名字直接返回：

```json
{"error":{"type":"model_not_found","requested":"gpt-4o-mini",
 "available_models":["auto","doubao-2-1-turbo","..."],"hint":"不确定就用 auto"}}
```

如果名字对、仍然收到豆包侧的「抱歉，发生未知错误暂无响应，您可以稍后再试，或尝试新建任务、切换模型」，那是**豆包服务端的兜底文案**，不是网关产生的。常见成因：账号对该模型没有权限、同一账号触发风控/并发限制、会话被打断。换 `auto` 再试一次，或在控制台「调试 · 运行日志」里看那次 `cli_task_failed` 的时间戳与相邻事件。

## 思考过程（模拟）

豆包 CLI 的 `stream-json` 只有四类帧（`system` / `stream_event` / `assistant` / `result`），
推理过程在 CLI 内部就被丢掉了，日志里也搜不到。所以这里用「提示词约定 + 网关拆分」模拟出一个
`reasoning_content` 通道：

1. 请求开启思考通道时，网关在提示词最前面追加一段格式约定，要求模型先写 `<analysis>…</analysis>`，再写最终回答；
2. 网关按字符流解析，标签被切在两次分片之间也能正确识别（`<analysis>` / `<thinking>` / `<thought>` 都接受）；
3. 推理部分走 `reasoning_content` 字段，正文走 `content`，两者共用同一条 SSE；标签本身不会出现在正文里。

开启方式（三种，任选）：

```bash
# 1. 请求体
-d '{"reasoning":true, ...}'
# 2. 请求头
-H "X-Doubao-Reasoning: 1"
# 3. 全局默认（启动前设置）
set DOUBAO_REASONING_DEFAULT=1
```

关闭优先于开启：请求体 `"reasoning": false` 或请求头 `x-doubao-reasoning: 0` 会覆盖环境变量。

非流式返回：

```json
{"choices":[{"message":{"role":"assistant","reasoning_content":"先确认题意…","content":"这个数是 8。"}}]}
```

流式返回的每个 chunk 里，`delta.reasoning_content` 与 `delta.content` 互斥出现，
客户端按字段分别累积即可。Cherry Studio、Open WebUI、LobeChat 等识别 `reasoning_content`
的客户端会自动把它渲染成可折叠的「思考中」区块。

注意：

- 这**不是**上游真正的推理通道，是提示词约束出来的，模型偶尔会无视格式（此时正文照常返回，只是没有 `reasoning_content`）；
- 每次请求会多约 200 字符的提示词开销；
- 字段名可通过 `DOUBAO_REASONING_FIELD` 改成 `reasoning`（部分客户端用这个名字）；
- 控制台「对话测试」页有独立的「思考」开关，可用来直接观察效果。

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

## 公网部署（重要）

默认配置只适合本机。要对外提供 API，请按下面方式部署，**不要把服务直接裸奔在公网上**：

1. 必须设置 `PUBLIC_MODE=1` 和 `DOUBAO_LOCAL_API_KEY`（或先在本机网页里生成密钥）。没有密钥时服务会拒绝启动。
2. 服务继续监听 `127.0.0.1`，由同机反向代理负责 HTTPS 和公网入口。只有代理在另一台机器时才设置 `HOST=0.0.0.0`，并用防火墙只允许代理 IP 访问该端口。
3. 反向代理**只**放行 `/v1/chat/completions`、`/v1/models` 和 `/health`；`/`、`/api/*` 一律拒绝。即使 `PUBLIC_MODE=1` 已在应用层禁用它们，代理层再挡一道更稳妥。
   媒体接口（`/v1/images/*`、`/v1/videos*`、`/v1/audio/*`、`/v1/jobs*`）按需放行，
   但 `/media/*` 在 `PUBLIC_MODE=1` 下不对外提供，产物 URL 只能本机访问。

Nginx 示例：

```nginx
server {
    listen 443 ssl http2;
    server_name api.example.com;
    ssl_certificate     /path/fullchain.pem;
    ssl_certificate_key /path/privkey.pem;

    client_max_body_size 2m;
    location /v1/ {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
    location = /health { proxy_pass http://127.0.0.1:8787/health; }
    location / { return 404; }
}
```

Caddy 示例：

```caddyfile
api.example.com {
    reverse_proxy /v1/* 127.0.0.1:8787
    reverse_proxy /health 127.0.0.1:8787
    respond /api/* 404
    respond / 404
}
```

启动示例：

```bash
PUBLIC_MODE=1 DOUBAO_LOCAL_API_KEY='你的长随机密钥' NO_BROWSER=1 node server.js
```

调用示例：

```bash
curl https://api.example.com/v1/chat/completions \
  -H "Authorization: Bearer 你的长随机密钥" \
  -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"你好"}]}'
```

公网模式的额外限制：客户端不能再通过 `doubao_cwd` / `X-Doubao-Cwd` 选择工作目录；公网模式不发送任何 CORS 头，浏览器跨域调用需要你自己在代理层配置；默认每 IP 每分钟 20 次，超出返回 429；`DOUBAO_TIMEOUT_MS` 默认缩短为 120 秒。

安全提醒：这个服务背后是你本机已登录的豆包 CLI 账号，本质上仍是单人/小团队工具。公开前请确认账号额度、CLI 权限模式和日志脱敏都能接受，不要把它当成多租户公共服务。

## 实现说明

- 提示词写入 `0600` 临时文件，通过 `doubao -p -` 的标准输入传入；不放在 argv 里，避免长度限制和进程列表泄露。
- `--output-format json` 取最后一个 `type: "result"` 帧的 `result.content`；`stream=true` 时用 `stream-json` 的 `content_block_delta` 逐块转发。
- 请求串行执行，避免同一账号多个 CLI 实例冲突。
- 只绑定本机回环地址；如需局域网访问，请自行加鉴权和 TLS，不要直接暴露。
