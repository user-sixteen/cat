# Cat · 手机端个人助理 Agent

Cat 是一个面向个人日程与出行场景的移动端 AI 助理 Demo。用户可以通过自然语言管理手机日历、联网搜索、规划地图路线、进行语音输入，并获得带参考来源的流式回答。

客户端使用 **Expo（React Native + TypeScript）**，后端使用 **Hono + Node.js + TypeScript**，对话模型接入 **DeepSeek**，Agent 循环由项目自行实现。

## 核心功能

- **流式对话**：通过 SSE 实时输出回答、工具调用状态和参考来源，支持联网搜索开关与多会话管理。
- **可挂起的 Agent 循环**：服务端工具直接执行；日历、定位等手机端工具通过 `tool_pending` 挂起，由 App 执行后调用 `/api/chat/resume` 回填结果并继续回答。
- **工具调用**：接入联网搜索、高德地图 MCP 8 个工具、系统日历增删查以及手机定位，并生成高德路线导航链接。
- **长期记忆**：异步抽取用户事实、偏好和待办，使用 PostgreSQL + pgvector 保存向量；结合高重要度画像注入与语义召回，并支持记忆查看、删除和清空。
- **语音输入**：按住录音（16kHz 单声道 AAC 32kbps），松开后以 multipart 二进制上传后端，由后端代理阿里云 `qwen3-asr-flash` 识别并自动发送；切到语音模式或按下说话时会预热到后端的连接。
- **可靠性与降级**：Redis 提供搜索结果、地图结果缓存、按设备限流和每日搜索配额；Redis、数据库或外部工具不可用时自动跳过相关能力。
- **离线演示**：未配置 DeepSeek Key 时自动使用本地 Mock 模型，能够跑通完整对话与工具调用链路。

## 界面预览

<table>
<tr>
<td align="center"><img src="docs/screenshots/02-chat-weather.png" width="250" /><br/><sub>流式问答与参考来源</sub></td>
<td align="center"><img src="docs/screenshots/04-tools-expanded.png" width="250" /><br/><sub>工具调用详情</sub></td>
<td align="center"><img src="docs/screenshots/10-memory-panel.png" width="250" /><br/><sub>长期记忆管理</sub></td>
<td align="center"><img src="docs/screenshots/11-voice-mode.png" width="250" /><br/><sub>语音输入</sub></td>
</tr>
</table>

## 技术栈

| 模块 | 技术 |
| --- | --- |
| 移动端 | Expo、React Native、TypeScript、AsyncStorage、expo-calendar、expo-location、expo-audio |
| 后端 | Node.js、Hono、TypeScript |
| 对话模型 | DeepSeek（OpenAI 兼容接口），支持离线 Mock |
| 长期记忆 | PostgreSQL、pgvector、阿里云 `qwen3.7-text-embedding-flash` |
| 搜索与地图 | DeepSeek Search API、Tavily / 博查 / Serper、高德地图 MCP |
| 缓存与限流 | Redis、ioredis |
| 语音识别 | 阿里云 `qwen3-asr-flash` |
| 部署 | Docker、Docker Compose、Caddy |

## 系统设计

```text
Expo App
  ├─ POST /api/chat ─────────────▶ Hono API ─▶ Agent 循环 ─▶ DeepSeek
  │                                  ├─ 服务端工具：web_search / 高德 MCP
  │                                  ├─ 会话历史：PostgreSQL / JSON 回退
  │                                  └─ 长期记忆：PostgreSQL + pgvector
  │
  ├─ 收到 tool_pending ─▶ 执行系统日历 / 定位
  └─ POST /api/chat/resume ──────▶ 回填工具结果并继续 Agent 循环
```

- Agent 使用模型原生 Function Calling，不解析 ReAct 文本；单轮最多 10 步，模型上下文读取最近 40 条消息。
- 挂起轮次同时保存在内存和 Redis（10 分钟 TTL），Redis 可用时服务重启后仍可恢复。
- 每轮回答结束后异步抽取长期记忆。高重要度画像常驻注入 System Prompt，其余记忆通过向量相似度召回。
- 对话限流默认每设备每分钟 20 次、每天 300 次；全局每日搜索配额默认 500 次。

## 项目结构

```text
.
├── mobile/                       # Expo（React Native + TypeScript）客户端
│   ├── App.tsx                   # 对话 / 日程页面入口
│   └── src/
│       ├── api.ts                # 聊天、SSE、恢复执行、会话与记忆接口
│       ├── asr.ts                # 录音 multipart 上传、语音识别与连接预热
│       ├── recording.ts          # 语音录音参数（16kHz 单声道 AAC 32kbps）
│       ├── calendar.ts           # 系统日历与手机端工具执行器
│       ├── location.ts           # 定位与坐标系转换
│       ├── chat-store.ts         # 本地多会话存储
│       ├── device.ts             # 设备标识 deviceId
│       └── screens/
│           ├── ChatScreen.tsx    # 对话、工具卡片、记忆、语音与侧栏
│           └── ScheduleScreen.tsx# 今日日程与提醒
├── server/                       # Hono + Node.js + TypeScript 后端
│   ├── src/
│   │   ├── index.ts              # HTTP 路由、SSE 与语音识别代理
│   │   ├── http.ts               # 全局 HTTP 连接池（长 keep-alive）与上游预热
│   │   ├── agent.ts              # 可挂起的 Agent 主循环
│   │   ├── run-store.ts          # 挂起轮次存储（Redis + 内存）
│   │   ├── tools.ts              # 基础工具 Schema 与手机端工具名单
│   │   ├── server-tools.ts       # 搜索、地图工具执行与结果处理
│   │   ├── mcp.ts                # 高德地图 MCP 客户端
│   │   ├── search.ts             # 多搜索提供方适配
│   │   ├── llm/                  # DeepSeek、Mock 与 Provider 选择
│   │   ├── session-store.ts      # 会话历史（PostgreSQL / JSON 回退）
│   │   ├── memory.ts             # 记忆抽取、冲突覆盖与注入
│   │   ├── memory-store.ts       # pgvector 记忆存储与语义召回
│   │   ├── embeddings.ts         # 云端 Embedding 调用
│   │   ├── redis.ts / cache.ts / limiter.ts # 缓存、限流与配额
│   │   ├── config.ts             # 环境变量配置
│   │   └── types.ts              # 消息、工具与 SSE 事件类型
│   ├── Dockerfile
│   └── .env.example
├── deploy/Caddyfile              # HTTPS 与 SSE 反向代理
├── docs/screenshots/             # 功能截图
├── docker-compose.yml            # api、pgvector、redis、可选 caddy
└── README.md
```

## 快速开始

环境要求：Node.js 22、npm；长期记忆和限流功能需要 PostgreSQL（pgvector）与 Redis，也可以直接使用 Docker Compose。

### 1. 启动后端

```bash
cd server
npm install
# 复制 .env.example 为 .env，按需填写模型、数据库和 Redis 配置
npm run dev
```

后端默认运行在 `http://localhost:8787`，可访问 `/health` 检查状态。

不填写 `DEEPSEEK_API_KEY` 时自动进入 Mock 模式。

### 2. 启动移动端

```bash
cd mobile
npm install
npx expo start
```

模拟器可直接使用默认后端地址；真机调试需在 `mobile/.env` 设置：

```env
EXPO_PUBLIC_API_BASE=http://<电脑局域网IP>:8787
```

### 3. Docker 启动后端依赖

```bash
docker compose up -d --build
```

该命令启动 API、PostgreSQL（pgvector）和 Redis。需要 HTTPS 域名时启用 `caddy` profile 并配置 `DOMAIN`。

## 主要配置

完整配置见 [server/.env.example](server/.env.example) 与 [mobile/.env.example](mobile/.env.example)。

| 变量 | 说明 |
| --- | --- |
| `DEEPSEEK_API_KEY` | DeepSeek Key；留空进入 Mock 模式 |
| `DASHSCOPE_API_KEY` | 阿里云百炼 Key，用于 Embedding 和语音识别 |
| `AMAP_MCP_KEY` | 高德地图 MCP Key；留空关闭地图工具 |
| `DATABASE_URL` | PostgreSQL 连接串；留空关闭长期记忆，会话回退 JSON 文件 |
| `REDIS_URL` | Redis 连接串；留空关闭缓存、限流和挂起轮次持久化 |
| `EXPO_PUBLIC_API_BASE` | 移动端访问的后端地址 |

## 主要接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 查看模型、搜索、地图、数据库与 Redis 状态 |
| POST | `/api/chat` | 发起对话，返回 SSE 流；可能以 `tool_pending` 挂起 |
| POST | `/api/chat/resume` | 回传手机端工具结果并继续 Agent |
| GET | `/api/sessions` | 获取会话列表 |
| POST | `/api/sessions/delete` | 批量删除会话 |
| GET | `/api/memory?userId=` | 查看指定设备的长期记忆 |
| POST | `/api/memory/delete` | 删除单条或清空设备记忆 |
| POST | `/api/asr/transcribe` | 上传音频并返回语音识别文本（`multipart/form-data` 的 `audio` 文件，或 JSON base64；`format` 支持别名归一化） |

## 已知不足

- 尚无账号与鉴权体系：长期记忆按 `deviceId` 隔离，限流也可通过更换 `deviceId` 绕过；CORS 当前完全开放。
- 日历写操作没有二次确认与审计日志，模型返回工具调用后会直接执行。
- 会话列表仍保存在单设备本地，未实现账号级跨设备同步；服务端会话接口主要用于删除。
- Web 端不支持系统日历与定位，日程相关功能需在 Android / iOS 上运行。
- iOS 尚未实机验证；第三方日历 App 是否展示 Cat 创建的日程取决于其同步机制。
- 挂起轮次 10 分钟后过期；未配置 Redis 或 Redis 不可用时只保存在内存，服务重启会丢失等待中的轮次。
- 长期记忆依赖云端 Embedding，记忆文本会发送给阿里云百炼；Embedding 失败时只能注入常驻画像，无法进行语义召回。
- 外部结果缓存为演示级实现，搜索和地图结果在 TTL 内可能不是最新数据。
- 语音输入为非实时识别（`qwen3-asr-flash` HTTP 接口），需要松开按钮后等待结果；尚未支持语音播报。

