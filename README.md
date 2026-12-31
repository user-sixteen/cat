# Cat · 手机端个人助理 Agent

手机端个人助理：客户端 **Expo（React Native + TypeScript）**，后端 **Hono + Node（TypeScript）**，模型 **DeepSeek（OpenAI 兼容接口）**，**手写 Agent 循环**。

- **工具分两类执行**：日历工具（`create_reminder`、`create_calendar_event`、`list_today_schedule`）在手机端由 `expo-calendar` 读写**系统日历**（Android CalendarProvider / iOS EventKit）；`web_search` 和高德地图 MCP 工具在服务端执行
- **联网搜索**：聊天时涉及实时信息（新闻、天气、股价等）会自动调用 `web_search` 检索网上信息并附参考来源。默认使用 **DeepSeek 官方 Search API**（`POST https://api.deepseek.com/v1/tools/search`，复用 `DEEPSEEK_API_KEY`，支持 `ori_question` 搜索意图、`summary` 长摘要、`date/authority/rerank_score` 等字段，按成功请求计费约 ¥0.005/次）；也可在 `.env` 配置 Tavily / 博查 / Serper 作为替代提供方
- **语音输入（按住说话 + 阿里云 qwen3-asr-flash；MuMu 与 Android 真机均已验证）**：输入区右侧是圆形描边图标按钮（`@expo/vector-icons`：Ionicons 声音图标 / MaterialCommunityIcons 键盘图标），发送按钮为圆形蓝色上箭头；文字模式点声音图标切到语音模式，显示「按住 说话」通栏按钮（按住 ≥0.4s 松开触发识别，过短提示“按住说话，松开结束”），右侧键盘图标切回文字模式。按住时用 `expo-audio` 录音（HIGH_QUALITY，Android 为 m4a/AAC，首次会弹麦克风权限），松开后读取音频 base64 调 `mobile/src/asr.ts` 的 `transcribeAudio()` → 后端 `POST /api/asr/transcribe` → 阿里云百炼 `qwen3-asr-flash`（HTTP 非实时；Key 只放服务端），识别文本自动作为用户消息发送；识别失败/没听清在输入栏下方提示
- **可收起左侧栏（DeepSeek 手机端风格）**：对话页左上角是圆形 ☰ 按钮，右上角是浅蓝「＋ 新对话」按钮（唯一的「新对话」入口）。点 ☰ 左侧滑入抽屉（约 82% 宽 + 半透明遮罩，滑入动画）：顶部固定一行留白，只在右上角放双横线（一长一短）收起图标，点它或遮罩关闭侧栏；第二行是灰色圆角卡片「对话记录」（左侧标题、右侧 ⌃/⌄ 对齐右侧）——**对话记录默认收起**，打开抽屉时显示「对话记录 ⌄」+「🧠 长期记忆 ›」两张同宽同款卡片；点「对话记录」卡片展开（卡片样式保持不变、箭头变 ⌃），卡片下方依次是搜索框 + 右侧圆形「选择」按钮、会话列表、底部「🧠 长期记忆」卡片；再点卡片收起。搜索框“搜索对话内容…”按标题和消息正文过滤（有关键词时显示清除按钮，底部“找到 N 条 / 共 N 条对话”，无结果显示“没有找到相关对话”）；圆形「选择」按钮进入「选择对话」模式（标题变「选择对话」+ 右侧圆形 ✕ 退出，列表每行勾选框，底部「全选 / 🗑 删除（N）」，删除前系统确认）；正常模式每行显示标题/时间/消息数 +「当前」或「切换」按钮；点「🧠 长期记忆」先收起侧栏再弹出记忆面板；点遮罩、双横线、切换会话或新建对话后自动收起
- **每日一句**：空会话欢迎页（“你好，我是 Cat”）标题下方显示一张每日一句卡片，日期和星期由手机本地时间生成（如「今天是12月29日，星期二，新的一天，愿你心里有光，眼里有景，忙有所值，闲有所趣，所求皆如愿，所行皆坦途。」），寄语先用固定文案，后续可替换为服务端 AI 生成（不带长期记忆）
- **参考来源折叠块**：回答末尾的“参考来源 / 参考资料 / 资料来源 / 信息来源”段落会自动抽出来渲染成默认收起的折叠块（标题「参考来源 · N 条」+ 右侧「展开 ▼」），点一下展开来源列表（可点链接）并变为「收起 ▲」，再点收回；旧对话记录里的来源段也会自动折叠
- **联网搜索开关**：输入框上方有「🌐 联网搜索（开启）/（关闭）」胶囊按钮（默认开启、蓝色高亮；点击关闭后变灰显示“🌐 联网搜索（关闭）”，再点恢复“🌐 联网搜索（开启）”）。**开启时本轮强制搜索**（不分场景）：提示词要求“无论问什么都先调用 web_search 至少一次”，同时服务端在第一步用 `tool_choice: {"type":"function","function":{"name":"web_search"}}` 强制模型先调 `web_search`（若上游不支持对象形式的 tool_choice 会自动退回 `auto` 重试一次），之后恢复正常循环。关闭时本轮 `/api/chat` 带 `webSearch: false`，服务端不下发 `web_search` 工具、提示词注明“联网搜索已关闭”，模型会如实告知并提示用户打开按钮
- **长期记忆（PostgreSQL + pgvector + 阿里云百炼 qwen3.7-text-embedding-flash）**：每轮回答结束后异步让 DeepSeek 抽取用户稳定信息（事实/偏好/事件/待办）写入 pgvector（`halfvec(1024)` + HNSW）；下一轮把 importance≥4 的结构化 profile 常驻注入 system prompt，其余用**云端向量模型 qwen3.7-text-embedding-flash** 按用户问题语义召回（余弦相似度 ≥0.52，top 5）按需注入；用户更新（搬家/改偏好）由模型标记 `replaces` 覆盖旧记忆；按客户端 `deviceId` 隔离，左上角 ☰ 侧栏底部/同级「🧠 长期记忆」可查看/删除/清空；未配置 `DATABASE_URL` 或 embedding 不可用时自动降级（不影响聊天）
- **Redis：外部结果缓存 + 限流/配额**：服务端接入 Redis（`REDIS_URL`，留空则关闭并自动跳过）。**外部结果缓存**：`web_search` 结果按「规范化 query + count」缓存（默认 600s，命中不消耗搜索配额）；高德 MCP 工具结果按「工具名 + 排序后的参数」缓存（地理编码 7 天、天气 30 分钟、地点/周边搜索 1 小时、路线 5 分钟）。**限流/配额**：`/api/chat` 按设备 `deviceId` 固定窗口限流（默认 20 次/分钟、300 次/天，超限返回 HTTP 429 + `Retry-After` + 中文错误，App 气泡直接显示），全局每日联网搜索配额默认 500 次（只在真实发起搜索时计数）；Redis 未配置/不可用时全部 **fail-open**，聊天不受影响
- **高德地图 MCP**：在 `server/.env` 填 `AMAP_MCP_KEY`（高德开放平台「Web服务」类型 Key）后，服务端用官方 MCP SDK 连接 `https://mcp.amap.com/mcp`，把地址解析、地点/周边搜索、驾车/公交/步行路线、天气、导航链接 8 个工具暴露给模型；问路时模型会自己先 `maps_geo` 转坐标再 `maps_direction_*` 规划路线
- Agent 循环是“可挂起”的两段式：服务端发现手机端工具调用后发 `tool_pending` 并挂起，App 执行完工具再调 `/api/chat/resume` 把结果回传，服务端继续流式回答；服务端工具（`web_search`）在循环里当场执行并把结果回填给模型
- 没配 `DEEPSEEK_API_KEY` 时自动进入**离线 mock 模式**，不花钱也能把整条链路跑通
- 已内置阿里云 Docker 部署（Dockerfile + docker-compose + Caddy HTTPS）

## 一、功能截图

以下为 MuMu 模拟器（Expo Go）实际运行截图，后端部署在阿里云轻量服务器（api + pgvector + redis），模型/向量/语音识别均走云端（DeepSeek / qwen3.7-text-embedding-flash / qwen3-asr-flash）。

<table>
<tr><td align="center"><img src="docs/screenshots/01-welcome.png" width="280" /><br/><sub>欢迎页：每日一句 + 建议按钮（联网搜索开启）</sub></td><td align="center"><img src="docs/screenshots/02-chat-weather.png" width="280" /><br/><sub>聊天问答：工具调用折叠组 + 流式回答 + 参考来源折叠</sub></td></tr>
<tr><td align="center"><img src="docs/screenshots/03-sources-expanded.png" width="280" /><br/><sub>参考来源展开：来源链接可点、「收起 ▲」、Agent 步数/耗时</sub></td><td align="center"><img src="docs/screenshots/04-tools-expanded.png" width="280" /><br/><sub>工具调用组展开：联网搜索 + 地图·天气查询明细卡片</sub></td></tr>
<tr><td align="center"><img src="docs/screenshots/05-chat-memory.png" width="280" /><br/><sub>长期记忆生效：问“我下个月什么计划”结合记忆提到日本大阪旅行</sub></td><td align="center"><img src="docs/screenshots/06-drawer-collapsed.png" width="280" /><br/><sub>左侧栏默认收起：「对话记录 ⌄」+「🧠 长期记忆 ›」两张卡片</sub></td></tr>
<tr><td align="center"><img src="docs/screenshots/07-drawer-expanded.png" width="280" /><br/><sub>左侧栏展开：搜索框、选择按钮、会话列表（当前/切换）</sub></td><td align="center"><img src="docs/screenshots/08-select-mode.png" width="280" /><br/><sub>选择对话模式：勾选后底部「删除（1）」变红、可全选</sub></td></tr>
<tr><td align="center"><img src="docs/screenshots/09-search.png" width="280" /><br/><sub>搜索对话内容：无结果空态「没有找到相关对话」+ 清除按钮</sub></td><td align="center"><img src="docs/screenshots/10-memory-panel.png" width="280" /><br/><sub>长期记忆面板：4 条记忆 + 逐条删除 + 清空全部</sub></td></tr>
<tr><td align="center"><img src="docs/screenshots/11-voice-mode.png" width="280" /><br/><sub>语音输入：按住 说话 + 键盘切换按钮（expo-audio 录音）</sub></td><td align="center"><img src="docs/screenshots/12-schedule.png" width="280" /><br/><sub>日程页：来自系统日历（12月29日 15:00–18:00 和王总开会，可删除）</sub></td></tr>
</table>

## 目录结构

```
.
├── mobile/                  # Expo（React Native + TypeScript）
│   ├── App.tsx              # 顶栏 + 标签页（对话 / 日程）
│   ├── app.json             # 含 expo-calendar（日历权限）与 expo-audio（麦克风权限）插件配置
│   ├── .env.example
│   └── src/
│       ├── api.ts           # fetch + SSE 解析 + /api/chat、/api/chat/resume、/api/sessions、/api/memory；429 JSON error 直接展示
│       ├── chat-store.ts    # 本地多会话存储（AsyncStorage：conversations + activeId，旧单会话数据自动迁移）
│       ├── device.ts        # 设备标识 deviceId（AsyncStorage），长期记忆按它隔离用户
│       ├── asr.ts           # 语音识别：阿里云 qwen3-asr-flash 配置常量 + transcribeAudio() 上传音频到后端
│       ├── calendar.ts      # expo-calendar 读写系统日历 + 手机端工具执行器
│       ├── config.ts        # API_BASE（EXPO_PUBLIC_API_BASE）
│       ├── theme.ts
│       └── screens/
│           ├── ChatScreen.tsx      # 流式对话、工具卡片、参考来源折叠块、每日一句、按住说话录音、可收起左侧栏（对话记录 + 长期记忆入口）、记忆面板
│           └── ScheduleScreen.tsx  # 系统日历的今日日程/提醒，可删除
├── server/                  # Hono + Node + TypeScript
│   ├── src/
│   │   ├── index.ts         # 路由：/health /api/chat /api/chat/resume /api/memory /api/memory/delete /api/asr/transcribe
│   │   ├── agent.ts         # 可挂起的 Agent 循环（startRun / resumeRun），注入长期记忆、结束后异步抽取
│   │   ├── tools.ts         # 4 个工具的 Schema + 手机端工具名单
│   │   ├── server-tools.ts  # 服务端执行的工具（web_search + 高德地图 MCP 工具适配）+ Redis 结果缓存 + 搜索配额
│   │   ├── session-store.ts # 会话历史落盘：data/sessions/<sessionId>.json（带时间戳；summary/memories 仅预留，长期记忆存 PostgreSQL）
│   │   ├── memory.ts        # 长期记忆：异步抽取 / 冲突覆盖（replaces）/ 注入构造（profile + 语义召回）
│   │   ├── memory-store.ts  # PostgreSQL + pgvector：memories 表（halfvec(1024) + HNSW）；memory_meta 记录向量模型，切换模型/维度时自动清旧向量
│   │   ├── embeddings.ts    # 云端向量：阿里云百炼 qwen3.7-text-embedding-flash（query 带 instruct / document、batch 20、超时降级）
│   │   ├── redis.ts         # Redis 连接（ioredis；未配置/断线时自动跳过，fail-open）
│   │   ├── cache.ts         # 外部结果缓存读写（JSON + TTL）
│   │   ├── limiter.ts       # 对话限流（每设备每分钟/每天）+ 全局每日搜索配额
│   │   ├── mcp.ts           # 高德地图 MCP 客户端（@modelcontextprotocol/sdk）
│   │   ├── search.ts        # 搜索提供方：deepseek（官方 Search API，默认）/ tavily / bocha / serper
│   │   ├── time.ts          # 北京时间处理
│   │   └── llm/
│   │       ├── deepseek.ts  # DeepSeek 流式 + tool_calls 解析
│   │       ├── mock.ts      # 无 Key 时的规则模拟
│   │       └── index.ts
│   ├── Dockerfile
│   ├── .dockerignore
│   └── .env.example
├── deploy/Caddyfile         # HTTPS 反代（可选）
├── docker-compose.yml       # api + pgvector + redis + 可选 caddy（embedding 走阿里云百炼）
└── README.md
```

## 本地跑起来

### 1. 启动后端

```bash
cd server
npm install
cp .env.example .env
# 方式 A（离线 mock，不花钱）：保持 DEEPSEEK_API_KEY 为空，或写 LLM_MODE=mock
# 方式 B（真实模型）：编辑 .env，填入 DEEPSEEK_API_KEY=sk-xxx
#   想启用长期记忆/语音/地图，再填 DASHSCOPE_API_KEY（embedding+ASR 共用）、AMAP_MCP_KEY
npm run dev
```

Windows PowerShell 用 `Copy-Item .env.example .env` 代替 `cp`。

启动后访问 `http://localhost:8787/health`，应返回 `{"ok":true,"llm":"mock",...}` 或 `"llm":"deepseek:deepseek-chat"`。

### 2. 启动客户端

```bash
cd mobile
npm install
cp .env.example .env      # 按需修改 EXPO_PUBLIC_API_BASE
npx expo start
```

| 运行方式 | 操作 | 默认后端地址 |
|---|---|---|
| 安卓模拟器（推荐，如 MuMu） | 见下方“MuMu 运行方式” | `http://10.0.2.2:8787` |
| Android 模拟器（AVD） | 按 `a` | `http://10.0.2.2:8787` |
| iOS 模拟器 | 按 `i` | `http://localhost:8787` |
| 真机（Expo Go 扫码） | 手机与电脑同一 Wi-Fi，`mobile/.env` 填 `EXPO_PUBLIC_API_BASE=http://<电脑局域网IP>:8787` | 手动配置 |
| Web | 按 `w` | `http://localhost:8787`（Web 不支持系统日历，日程页会提示） |

**MuMu 运行方式**（已在 MuMu 上验证）：

```bash
# 1) 宿主机装好 Expo Go（host.exp.exponent，SDK 58）并连接 MuMu
adb connect 127.0.0.1:16384
adb -s 127.0.0.1:16384 reverse tcp:8081 tcp:8081
adb -s 127.0.0.1:16384 reverse tcp:8787 tcp:8787
# 2) 启动 Metro（watch 模式，别用 CI=1，否则改了代码不会热更新）
cd mobile && npx expo start --port 8081
# 3) 在 MuMu 里用深链打开 Cat
adb -s 127.0.0.1:16384 shell am start -a android.intent.action.VIEW -d "exp://127.0.0.1:8081" host.exp.exponent
```

首次进入会弹系统日历权限（允许 Cat 访问日历）；也可提前授权：
`adb -s 127.0.0.1:16384 shell pm grant host.exp.exponent android.permission.READ_CALENDAR`（`WRITE_CALENDAR` 同理）。

### 3. 试这几句

- `今天有什么安排`
- `明天下午三点和张总开会`
- `提醒我今晚八点吃药`

预期效果：对话页出现“工具调用 · 创建提醒/创建日程/查询日程”卡片（含执行结果），随后是模型的自然语言确认；事件被写入**系统日历**（在 MuMu 的 Fossify Calendar 或手机自带日历 App 可查看）；切到“日程”页看到的是从系统日历读出来的当天日程/提醒，并支持删除。

## 接口说明

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | `{ ok, llm, mock, search, map, memory, redis, time }`；`memory` 为 `pgvector+<embedding模型>` 或 `off`，`redis` 为 `on`/`off` |
| POST | `/api/chat` | body `{ sessionId?, message, webSearch?, deviceId? }`（`webSearch` 默认 `true`，`false` 时本轮不提供 `web_search` 工具；`deviceId` 用于长期记忆按设备隔离/限流），返回 SSE 流；需要设备执行工具时会以 `tool_pending` 结束本段；超过限流/配额返回 HTTP 429 `{ error }`（分钟限流带 `Retry-After`） |
| POST | `/api/chat/resume` | body `{ runId, results: [{ id, ok, summary, message?, data? }] }`，回填手机端工具结果并继续同一轮 SSE |
| GET | `/api/sessions` | 列出服务端落盘的会话摘要（sessionId、标题、消息数、更新时间） |
| POST | `/api/sessions/delete` | body `{ ids: string[] }`，批量删除服务端落盘的会话文件 |
| GET | `/api/memory?userId=<deviceId>` | 列出该设备的长期记忆：`{ enabled, ready, userId, memories: [{ id, kind, content, importance, createdAt, updatedAt, expiresAt }] }` |
| POST | `/api/memory/delete` | body `{ userId, ids? }`：传 `ids` 删指定记忆，不传清空该设备全部记忆（硬删除） |
| POST | `/api/asr/transcribe` | 语音识别：后端代理阿里云百炼 `qwen3-asr-flash`。入参 multipart（文件字段 `audio`，可选 `format`/`language`）或 JSON `{ audio: base64/dataURL, format?, language? }`；返回 `{ ok, text, language, model }`；未配 `DASHSCOPE_API_KEY` 返回 503，音频过大 413，上游失败 502 |

SSE 事件（`event:` 名与 data 里的 `type` 一致）：

| 事件 | 数据 | 说明 |
|---|---|---|
| `meta` | `{ sessionId, llm }` | 本轮流开始，返回当前用的模型/provider |
| `delta` | `{ text }` | 回答的流式增量 |
| `tool_call` | `{ id, name, arguments }` | 模型决定调用工具（UI 先显示“执行中”） |
| `tool_pending` | `{ runId, calls }` | 本轮挂起，等 App 在手机端执行这些工具 |
| `tool_result` | `{ id, name, ok, summary }` | App 回传后，服务端确认并转发工具结果 |
| `done` | `{ latencyMs, steps, usage? }` | 本轮流结束 |
| `error` | `{ message }` | 出错 |

一轮工具调用的时序：

```
App ──POST /api/chat──▶ 服务端（模型返回 tool_calls，发 tool_call + tool_pending 后结束本段）
App 用 expo-calendar 执行工具（写系统日历 / 读系统日历）
App ──POST /api/chat/resume──▶ 服务端（回填 tool 消息，再调模型，流式返回最终回答 + done）
```

curl 测试（mock 模式下会先返回 `tool_pending`）：

```bash
curl -N -X POST http://localhost:8787/api/chat \
  -H "Content-Type: application/json" \
  -d '{"message":"今天有什么安排"}'
```

## 工具定义（Schema 在服务端；日历工具手机端执行，web_search 服务端执行）

| 工具 | 执行位置 | 作用 | 参数 |
|---|---|---|---|
| `web_search` | 服务端 | 联网搜索，获取实时信息 | `query`（短关键词，如“深圳天气”）、`count?`（1–8，默认 5） |
| `maps_geo` / `maps_text_search` / `maps_around_search` / `maps_direction_driving` / `maps_direction_transit_integrated` / `maps_direction_walking` / `maps_direction_bicycling` / `maps_weather` | 服务端（高德地图 MCP） | 地址解析、地点/周边搜索、驾车/公交/步行/骑行路线、天气 | 见高德 MCP 工具 Schema（由 `tools/list` 动态转成 ToolDef） |
| `create_reminder` | 手机端 | 创建提醒 | `title`、`remind_at`（ISO 8601，带 `+08:00`） |
| `create_calendar_event` | 手机端 | 创建日程 | `title`、`start_at`，可选 `end_at`（缺省 1 小时）、`location`、`note` |
| `list_today_schedule` | 手机端 | 查询某天日程/提醒 | `date?`（`YYYY-MM-DD`，缺省今天） |
| `get_current_location` | 手机端（expo-location） | 获取手机当前位置（WGS-84 → 转成高德 GCJ-02），用于用户没说出发地时的起点/“附近”的中心点 | 无 |

没说出出发地时（如“去宝安机场怎么走”“附近有什么好吃的”）：模型不会沿用历史对话里的旧地点，先调 `get_current_location` 用手机当前位置；定位不可用时（无权限 / 无 GMS 的模拟器超时）会如实说明并反问用户从哪里出发。`expo-location` 在 Android 上依赖 Google Play 服务，MuMu 这类无 GMS 的模拟器取不到定位；真机上会直接使用 GPS 位置。

联网搜索的配置（`server/.env`）：

```
SEARCH_PROVIDER=auto          # auto / deepseek / tavily / bocha / serper / off
TAVILY_API_KEY=               # 可选
BOCHA_API_KEY=                # 可选（博查 web-search）
SERPER_API_KEY=               # 可选（Google Serper）
```

- `auto`：优先 DeepSeek 官方 Search API（只要配了 `DEEPSEEK_API_KEY` 就用它；不需要额外的搜索 Key），其次按配置的 Key 用 tavily → bocha → serper，都没有就关闭联网搜索（`off`）
- DeepSeek 搜索请求：`{ query: <模型生成的搜索词>, count, ori_question: <用户原始问题> }`，返回的 `title / url / summary（约 600–800 字，给模型读）` 映射为 `{title, url, snippet}`，并在 snippet 里带上站点/发布日期/是否权威来源；`rerank_score` 高的排在前面
- 计费：DeepSeek Search API 按成功请求次数（HTTP 200 且 `results` 非空）收费，每 1,000 次 5 元，`count` 不影响价格
- 搜索结果是统一的 `{title, url, snippet}`，模型据此回答并在末尾列出参考来源

高德地图 MCP 的配置（`server/.env`）：

```
AMAP_MCP_KEY=                 # 高德开放平台「Web服务」类型的 Key，留空则不启用地图工具
# MAP_MCP_URL=                # 可选，默认 https://mcp.amap.com/mcp?key=<AMAP_MCP_KEY>
```

- 用官方 `@modelcontextprotocol/sdk` 的 `Client` + `StreamableHTTPClientTransport` 连接，懒加载、失败自动重连；工具列表缓存 10 分钟
- 只暴露 8 个常用工具（`maps_geo`、`maps_text_search`、`maps_around_search`、`maps_direction_driving`、`maps_direction_transit_integrated`、`maps_direction_walking`、`maps_direction_bicycling`、`maps_weather`），其余高德 MCP 工具不注册，控制每轮 tools Schema 体积；不暴露 `maps_schema_navi`（它只返回默认驾车的 `amapuri://navi` 链接）
- **按距离推荐路线**（提示词第 9 条）：≤3 公里查步行 + 骑行（可补公交）；3–15 公里查骑行/公交/驾车中合理的 2–3 种；15–100 公里查公交 + 驾车；>100 公里或驾车 >2 小时（跨城/长途）除驾车/公交外必须补充火车/飞机方案（用 `web_search` 查高铁车次/航班，并附工具结果里的高德火车票/飞机票查询链接）。回答开头给出「推荐方案 + 理由」
- **出行方式正确的导航链接**：路线规划工具执行后，服务端根据 `origin/destination` 坐标生成 `amapuri://route/plan/?sourceApplication=cat&slat=..&slon=..&sname=..&dlat=..&dlon=..&dname=..&dev=0&t=<0驾车|1公交|2步行|3骑行|4火车|10飞机>`（`sname/dname` 来自之前 `maps_geo` 解析出的地名，公交还会带 `scity/dcity`），附在该工具结果里让模型原样输出；App 里 `amapuri://` 链接显示为“打开高德地图导航”，点一下唤起高德对应出行方式的路线规划页（`t=4` 打开高德「火车」页显示 12306 车次与票价；`t=10` 打开高德「飞机」页显示航班/单程往返）
- **长途自动附加火车/飞机链接**：路线规划工具返回的全程距离 ≥ 100 公里时，服务端会在工具结果里额外追加 `t=4` 火车票查询链接和 `t=10` 飞机票查询链接，并提醒模型补充火车/飞机方案
- **高德 `t` 值实测表**（MuMu 高德）：0 驾车、1 公交、2 步行、3 骑行、4 火车、5 客车、6 网约车、7 货车、8 驾车变体、9 驾车避限行、10 飞机、11 摩托车、12 新能源、13 代驾、14 拼车
- 结果截断到 3000 字回填给模型；工具卡片摘要会解析 JSON 生成可读文案（如“地图·地址解析：深圳北站 → 114.02…（龙华区）”“地图·公交路线：4 个方案，全程约 25 公里”）
- 路线规划由模型自动多步完成：先用 `maps_geo` 把地名转成“经度,纬度”，再调 `maps_direction_*`（Agent 循环单轮步数上限已调到 8 步）

长期记忆的配置（`server/.env`，不配 `DATABASE_URL` 则关闭长期记忆）：

```
DATABASE_URL=postgres://cat:cat_local_dev@127.0.0.1:5432/cat  # 留空则关闭长期记忆
DASHSCOPE_API_KEY=sk-xxx                                      # 阿里云百炼 Key（ASR 与 embedding 共用，只放服务端）
EMBEDDING_BASE_URL=https://dashscope.aliyuncs.com             # 也可填业务空间域名 https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com
EMBEDDING_MODEL=qwen3.7-text-embedding-flash
EMBEDDING_DIM=1024
MEMORY_MIN_SIMILARITY=0.52                                    # 语义召回最低余弦相似度（qwen3.7-flash 实测校准值）
# MEMORY_TOP_K=5
# MEMORY_PROFILE_LIMIT=20
```

- 本地起库：`docker run -d --name cat-pgvector --restart unless-stopped -e POSTGRES_USER=cat -e POSTGRES_PASSWORD=cat_local_dev -e POSTGRES_DB=cat -p 127.0.0.1:5432:5432 -v cat_pgdata:/var/lib/postgresql/data pgvector/pgvector:pg17`；服务启动时自动 `CREATE EXTENSION vector`、建 `memories` 表（`embedding halfvec(1024)` + HNSW `halfvec_cosine_ops` 索引，另建 `(user_id, active)` 索引）与 `memory_meta` 表
- 向量模型：`qwen3.7-text-embedding-flash`（阿里云百炼，1024 维默认，单请求最多 20 条，单价 0.000125 元/千 Token，新用户 100 万 Token/90 天免费额度）；原生接口 `POST {EMBEDDING_BASE_URL}/api/v1/services/embeddings/text-embedding/text-embedding`，请求体 `{ model, input:{texts}, parameters:{dimension, text_type, instruct?} }`；查询侧 `text_type=query` + 英文 `instruct`（"Given a user question for a personal assistant, retrieve relevant long-term memory about the user"），文档侧 `text_type=document`；返回向量在入库前做 L2 归一化
- 超时与降级：查询侧 8s、后台写入 30s；超时/网络失败只打日志并跳过本轮向量（`embedQuery`/`embedDocuments` 返回 null，事实仍可入库为无向量、聊天不受影响）；未配 `DASHSCOPE_API_KEY` 或 mock 模式下不调用云端
- 模型切换保护：`memory_meta` 记录 `embedding_model:dim`，启动时发现模型/维度变化会自动 `UPDATE memories SET embedding = NULL`（文字记忆保留、旧向量清空，避免不同模型的向量混用）；另若维度变化会迁移 `embedding` 列（`halfvec(n)`）
- 相似度阈值：`MEMORY_MIN_SIMILARITY=0.52` 按 qwen3.7-flash 实测校准——相关查询 0.556~0.676（宠物叫什么名字→猫 0.676；住哪个城市→深圳 0.656；叫什么名字→小张 0.650；饮食忌口→不吃辣 0.556；周末做什么→爬山 0.667），不相关最高 0.570（宠物问题→“用户叫小张”）、常见 0.40~0.47；结合 profile 去重后取 0.52
- 写入（每轮 `done` 之后异步、按用户串行，不阻塞回复）：DeepSeek 从本轮“用户 + 助手”对话抽取 `{ kind, content, importance, ttlDays?, replaces? }`（最多 5 条），不记一次性命令、工具结果、助手建议、敏感信息；新记忆与已有记忆向量相似度 ≥0.92 或文本完全相同则合并更新，模型标记 `replaces` 时覆盖对应旧记忆（如搬家、改偏好）
- 注入（每轮请求前）：importance≥4 的结构化 profile（最多 20 条）常驻；其余用用户问题向量在 pgvector 中 HNSW 召回 top 5（余弦相似度 ≥0.52）按需注入；profile 预算约 800 字、语义召回约 500 字
- 按设备隔离：App 首次启动生成 `deviceId` 存 AsyncStorage（`cat.deviceId.v1`），`/api/chat` 随请求带上；服务端 `user_id` 用它，未传则 `default`
- App 左上角 ☰ 侧栏的「🧠 长期记忆」入口：先收起侧栏，再弹出底部面板显示当前设备的记忆（内容 / 类型 / 时间），支持逐条删除与清空全部（系统确认框，硬删除）

Redis 缓存与限流配置（`server/.env`，不配 `REDIS_URL` 则关闭）：

```
REDIS_URL=redis://127.0.0.1:6379
RATE_LIMIT_PER_MINUTE=20          # 每设备每分钟 /api/chat 上限（0=不限）
RATE_LIMIT_PER_DAY=300            # 每设备每天上限（0=不限）
SEARCH_DAILY_QUOTA=500            # 全局每日联网搜索上限（0=不限，缓存命中不消耗）
CACHE_SEARCH_TTL_SEC=600          # 搜索结果缓存 TTL（秒）
```

- Redis 客户端用 `ioredis`（`server/src/redis.ts`）：启动时连接，`enableOfflineQueue:false` + 短超时，断线/未配置时 `getRedis()` 返回 `null`，缓存与限流全部自动跳过（fail-open）；`/health` 的 `redis` 字段反映连接状态
- 外部结果缓存（`server/src/cache.ts` + `server/src/server-tools.ts`）：
  - `web_search`：key `cat:cache:search:v1:<sha1(小写化 query|count)>`，TTL `CACHE_SEARCH_TTL_SEC`（默认 600s）；空结果不缓存；命中缓存不消耗搜索配额
  - 高德 MCP 工具：key `cat:cache:map:v1:<工具名>:<sha1(排序后参数 JSON)>`，只缓存成功结果；TTL：`maps_geo` 7 天、`maps_weather` 30 分钟、`maps_text_search`/`maps_around_search` 1 小时、路线类 5 分钟；`maps_geo` 命中缓存时会用缓存里的 `geoLocation` 回填“坐标→地名”表，后面的路线链接仍能带上 `sname/dname`
- 限流/配额（`server/src/limiter.ts`）：
  - 对话限流：key `cat:rl:chat:min:<dev:deviceId|ip:IP>:<分钟时间戳>`（TTL 120s）与 `cat:quota:chat:day:<...>:<YYYY-MM-DD>`（TTL 2 天，按北京时间），`MULTI/INCR/EXPIRE` 原子计数；超限返回 HTTP 429，分钟限流带 `Retry-After` 秒数
  - 全局搜索配额：key `cat:quota:search:day:<YYYY-MM-DD>`（TTL 2 天），只在真实调用 `searchWeb` 前 `INCR` 判断；超限时 `web_search` 工具返回失败“今日联网搜索次数已达上限”，模型如实告知并改用其他工具
  - 限流主体：合法 `deviceId` → `dev:<deviceId>`；没有合法 `deviceId` → `ip:<x-forwarded-for 第一个 IP 或 x-real-ip>`

语音识别（`server/.env`，后端代理阿里云 `qwen3-asr-flash`，客户端已用 expo-audio 录音）：

```
DASHSCOPE_API_KEY=            # 阿里云百炼 Key（只放服务端，不进 App）
ASR_MODEL=qwen3-asr-flash
# DASHSCOPE_BASE_URL=https://dashscope.aliyuncs.com   # 新加坡用 https://dashscope-intl.aliyuncs.com
```

- 服务端：`POST /api/asr/transcribe` 接收音频（multipart 文件字段 `audio` 或 JSON base64/dataURL）→ 调百炼 `POST {DASHSCOPE_BASE_URL}/api/v1/services/aigc/multimodal-generation/generation`（`qwen3-asr-flash`，`asr_options.language` 默认 `zh`，45s 超时）→ 返回 `{ok, text, language, model}`；音频上限 10MB
- 客户端：`ChatScreen` 用 `expo-audio` 的 `useAudioRecorder(RecordingPresets.HIGH_QUALITY)`：按住时请求 `RECORD_AUDIO` 权限 → `setAudioModeAsync({ allowsRecording: true })` → `prepareToRecordAsync()` → `record()`；松开 → `stop()` → `expo-file-system/legacy` 读取音频 base64 → `transcribeAudio({ audio, format: 'm4a', language: 'zh' })` → 文本自动 `send()`；权限弹窗期间松手/快速松手会重置 recorder，不会留下已 prepare 的会话（`already been prepared` 自动 stop 后重试）
- 权限文案：`app.json` 的 `expo-audio` 插件配置了 `microphonePermission`（“Cat 需要访问麦克风，用于语音输入。”）；Web 端提示“语音输入请在手机 App 上使用”
- 安全：`DASHSCOPE_API_KEY` 只在服务端 `.env`，不进 App、不进 git

手机端（`mobile/src/calendar.ts`）的日历策略：

- 权限：`requestCalendarPermissionsAsync`，拒绝则工具返回失败原因，由模型向用户解释
- 选日历：优先可写、且 `isVisible`/`isSynced` 为真的日历；没有可写日历时自动创建一个本地日历 `Cat`（`isVisible: true, isSynced: true`）
- 已知坑：`expo-calendar` 的旧版 `getEventsAsync` 只返回**可见日历**的事件（Instances `VISIBLE = 1`），所以创建/选用日历时必须保证 `isVisible`、`isSynced` 为真，否则系统日历 App 看不到、自己也可能读不到

## 阿里云部署

### 准备

1. 阿里云**轻量应用服务器**（或 ECS）：2C1G 起可用（1GiB 建议按下面加 2G swap），推荐 2C2G；系统选 Ubuntu 24.04，或应用镜像选 Docker（预装 Docker）；记下公网 IP；
2. 防火墙/安全组放行：`22`（建议只开自己的 IP）、`8787`（IP 直连阶段）；走域名 HTTPS 时放行 `80`、`443`；
3. 安装 Docker 与 Compose：

```bash
sudo apt update
sudo apt install -y docker.io docker-compose-v2
sudo usermod -aG docker $USER    # 重新登录后生效
```

若系统源没有 `docker-compose-v2`，用 Docker 官方脚本或阿里云镜像源安装 `docker-ce` + `docker-compose-plugin`。选了 Docker 应用镜像的话先 `docker compose version` 确认自带 compose 插件。

**小内存机器（1GiB）先加 2G swap**（避免 `docker compose build` 或数据库峰值 OOM）：

```bash
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile
sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

### 上传代码并配置

```bash
# 本地执行（或在服务器上 git clone；server/.env 在 .gitignore 里不会随 git 带上）
scp -r server deploy docker-compose.yml root@<服务器IP>:~/cat/
ssh root@<服务器IP>
cd ~/cat/server && cp .env.example .env && vim .env
```

`server/.env` 里至少填 3 个 Key（**值前后不要带空格/引号**，Docker `--env-file` 不会 trim）：
`DEEPSEEK_API_KEY`（对话）、`DASHSCOPE_API_KEY`（云端 embedding + ASR 共用）、`AMAP_MCP_KEY`（高德地图 MCP）；
`DATABASE_URL` / `EMBEDDING_*` / `REDIS_URL` 保持示例值即可（compose 会覆盖为 `pgvector` / `https://dashscope.aliyuncs.com` / `redis` 内网地址）。

> **Redis（可选）**：`docker-compose.yml` 已内置 `redis` 服务（`redis:7-alpine`，AOF，只在内网），api 默认连 `redis://redis:6379`；不配 `REDIS_URL` 或 Redis 不可用时缓存/限流自动跳过。
>
> **长期记忆（可选）**：`docker-compose.yml` 已内置 `pgvector` 服务，api 容器默认连接 `postgres://cat:cat_local_dev@pgvector:5432/cat`；向量模型走阿里云百炼 `qwen3.7-text-embedding-flash`（复用 `server/.env` 里的 `DASHSCOPE_API_KEY`，默认 `https://dashscope.aliyuncs.com`，不需要再部署 Ollama/下载模型）。也可暂不配 `DATABASE_URL` 关闭长期记忆。

### 方式一：无域名，IP + HTTP 直连（最快，已实际部署验证）

**推荐：本地构建 + 传镜像（服务器不用等 Docker Hub / 不用 build）**

```bash
# 本地（E:/agent demo，Docker Desktop 已启动）
docker build -t cat-server:latest ./server
docker save cat-server:latest pgvector/pgvector:pg17 redis:7-alpine | gzip -1 > cat-images.tar.gz
scp cat-images.tar.gz docker-compose.yml root@<服务器IP>:~/cat/   # docker-compose.yml 放到 ~/cat/

# 服务器
cd ~/cat && gunzip -c ~/cat-images.tar.gz | docker load
docker compose up -d --no-build
docker compose ps                   # cat-api-1 / cat-pgvector-1 / cat-redis-1 均 healthy
curl http://127.0.0.1:8787/health   # 期望：deepseek:deepseek-chat / search:deepseek / map:amap-mcp / memory:pgvector+qwen3.7-text-embedding-flash / redis:on
```

也可以直接在服务器上 `cd ~/cat && docker compose up -d --build`（1GiB 机器先加 swap；compose 已给 api 固定 `image: cat-server:latest`，并 `depends_on` 等 pgvector/redis healthy 后再启动 api，避免刚启动时连不上库导致记忆关闭）。

compose 已为小内存做了限制：pgvector `shared_buffers=64MB、work_mem=4MB`，redis `maxmemory 64mb`；`pgvector` + `redis` + `api` 三个容器空闲约 400–600MB，**2C1G + 2G swap 已实际部署跑通**；无需 Ollama、无需下载模型。

阿里云防火墙放行 8787 后，手机端 `mobile/.env` 设置：

```
EXPO_PUBLIC_API_BASE=http://<服务器公网IP>:8787
```

改完重启 Expo / 重新打包。会话历史持久化在服务端 `DATA_DIR/sessions`（compose 里是 `cat-data` 卷），长期记忆在 `pgvector` 的 Postgres 卷里，日程数据在手机本地系统日历、不经过服务器。

### 方式二：有域名 + HTTPS（推荐，需要时）

前提：域名 A 记录解析到服务器；**大陆节点绑定域名需完成 ICP 备案**，不想备案就把服务器买在香港/新加坡地域。

```bash
cd ~/cat
DOMAIN=api.example.com docker compose --profile caddy up -d --build
```

Caddy 会自动申请证书并反代到 `api:8787`（`flush_interval -1` 保证 SSE 立即刷出）。手机端设置：

```
EXPO_PUBLIC_API_BASE=https://api.example.com
```

启用 Caddy 后，建议在阿里云防火墙关闭 8787 的公网访问。

### 常用运维命令

```bash
docker compose ps                # 查看状态
docker compose logs -f api       # 查看日志
docker compose restart api       # 只重启 api（改了 .env 后）
docker compose up -d --build     # 改代码后重新构建（或先 git pull；只更新镜像可用 --no-build）
docker compose down              # 停止并删除容器（数据卷保留；加 -v 会连数据卷一起删，慎用）
```

### 上线前注意

- `server/.env` 绝对不要提交进 git；在 DeepSeek 控制台设额度上限、阿里云费用中心设预算告警；
- **`server/.env` 的 `KEY=VALUE` 不要带首尾空格或引号**：本地 Node 解析会 trim，但 Docker `--env-file` 按原样注入，带空格会导致容器里 DeepSeek 401 / 高德 Key 失效（本次部署检查已遇到并修正本地 `.env`）；
- compose 的 `api.environment` 会覆盖 `server/.env` 里的 `DATA_DIR` / `DATABASE_URL` / `EMBEDDING_*` / `REDIS_URL`：容器内固定 `DATA_DIR=/data` 并连 compose 的 `pgvector`、`redis`；embedding 默认 `https://dashscope.aliyuncs.com`，`DASHSCOPE_API_KEY` 从 `server/.env` 注入（也可填业务空间专属域名）；
- 当前是演示配置：无鉴权、限流仅按 `deviceId`（可被改 deviceId 绕过）、CORS 全开、挂起的待执行轮次存内存（重启会丢，后续可用 Redis）——公网长期使用前需要补上；
- 向量走云端 API 后服务器不用再跑 Ollama/下载模型，2C1G（+2G swap）机器只跑 api + pgvector + redis 即可（已实际部署）；可用阿里云百炼的免费额度（qwen3.7-text-embedding-flash 100 万 Token/90 天）；
- 国内服务器直连 `https://api.deepseek.com` 与 `https://dashscope.aliyuncs.com`（embedding/ASR）即可，无需代理。

## 本次验证记录

- **server**：`npm run typecheck` 通过；mock 模式启动；`/health`、`/api/chat` 挂起 → 客户端回传 → `/api/chat/resume` 继续的完整时序验证通过
- **mobile**：`npx tsc --noEmit` 通过
- **MuMu 模拟器 + Expo Go + 真实 DeepSeek + 系统日历**（已实际操作验证）：
  - 点击“明天下午三点和张总开会” → 工具卡片“已创建日程：和张总开会（12月29日 15:00–16:00）”，事件写入系统日历（CalendarProvider），模型确认；
  - 点击“提醒我今晚八点吃药” → 工具卡片“已创建提醒：吃药（12月28日 20:00）”，写入系统日历并带提醒；
  - “日程”页从系统日历读出当天安排（支持 `‹ ›` 前后切日期与“回到今天”，例如切到 12月29日 能看到“和张总开会 15:00–16:00”“和王总开会 15:00–18:00”）；今天没有安排时还会提示“明天有 N 项安排”的快捷入口；可删除；
  - 点击“今天有什么安排” → 工具卡片“查询日程 · 2026-12-28 共 1 项：- [提醒] 12月28日 20:00 吃药” → 模型回答“今天只有 1 项安排：20:00 吃药…”；
  - 系统日历权限弹窗（Expo Go → 读写日历）已授予并通过。
- **联网搜索（真实 DeepSeek + DeepSeek 官方 Search API，已实际验证）**：
  - `/health` 显示 `"search":"deepseek"`；“黎曼猜想” → 模型调用 `web_search {"query":"黎曼猜想 最新进展"}` → DeepSeek 搜索返回 5 条相关结果（院士资讯、黎曼猜想被证明的报道等）→ 回答结合搜索给出基本情况与最新进展（约 5.2s）；
  - “今天深圳天气怎么样” → `web_search {"query":"深圳天气"}` + `maps_weather` 查询，回答今天天气并附来源（约 3.1s）；
  - MuMu 里点“今天深圳天气怎么样”：工具卡片显示“工具调用 · 联网搜索 · 完成 · 搜索「深圳天气」：找到 5 条结果（…）”，回答含天气数据和来源链接（Agent 2 步 · 4.1s）；
  - mock 模式下含“搜索/最新/新闻/天气”等词的输入也会触发 `web_search` 工具调用。
  - 联网搜索开关（已实际验证）：`webSearch:false` 问“最近有什么科技新闻？”→ 无工具调用，回答“联网搜索功能在本轮已关闭…可以点击输入框上方的「联网搜索」按钮开启后，再问我一次”；不传（默认开启）同一问题 → 调用 `web_search` 并给出新闻摘要；MuMu 里输入框上方胶囊按钮默认蓝色“🌐 联网搜索（开启）”，点一下变灰“🌐 联网搜索（关闭）”，再点恢复。
  - 开启即强制搜索（已实际验证）：默认开启时无论问什么（如“你好”）都会先调用 `web_search`（提示词 + 首步 `tool_choice` 强制 web_search 双保险）；`webSearch:false` 问“你好”→ 无工具调用、直接回答。
- **高德地图 MCP（真实 DeepSeek + 高德 MCP + 真实 Key，已实际验证）**：
  - “从深圳北站到宝安机场怎么坐地铁？”：`maps_geo` ×2（深圳北站 → 114.025796,22.608443 龙华区；深圳宝安国际机场 → 113.808156,22.636116 宝安区）→ `maps_direction_transit_integrated`（5 个方案，全程约 25 公里）→ 服务端生成 `amapuri://route/plan/?...&sname=深圳北站&dname=深圳宝安国际机场&scity=深圳&dcity=深圳&t=1` → 回答给出换乘方案 + “打开高德地图导航”链接（约 4.5s，3 步）；
  - 按距离推荐（已实际验证）：短途“从深圳北站到民治地铁站怎么走”（约 2.3km）→ 查步行 + 骑行 + 公交，推荐地铁并给出“地铁/步行/骑行”三种链接（t=1/2/3）；中途“从深圳北站到深圳湾公园怎么走”（约 13km）→ 查公交 + 驾车，推荐地铁并说明步行/骑行不合适（t=1/0）；长途“从深圳北站到北京怎么走”（约 2150km）→ 查公交 + 驾车，服务端自动附 `t=4` 火车票链接和 `t=10` 飞机票链接，模型用 `web_search` 查高铁/航班后推荐高铁并给出飞机方案（回答里同时带 t=4 / t=1 / t=10 / t=0 四种链接，约 8.5s，3 步）；
  - MuMu 里点“从深圳北站到宝安机场怎么坐地铁” → 点回答末尾的“打开高德地图导航” → 高德地图打开**公共交通**路线规划页（深圳北站 → 深圳宝安国际机场，公共交通 tab，1 小时 10 分，地铁 5 号线换 11 号线）；
  - “深圳湾公园附近有什么好吃的？”：`maps_geo` → `maps_around_search`（2 公里内 20 个结果）→ 分类推荐餐厅（约 4.4s，3 步）；
  - MuMu 里点“从深圳北站到宝安机场怎么坐地铁”：三张工具卡片（地图·地址解析 ×2、地图·公交路线，均“完成”）+ 换乘方案回答 + 高德导航链接（Agent 3 步 · 3.7s）。
- **长期记忆（PostgreSQL + pgvector + 云端 qwen3.7-text-embedding-flash，已实际验证）**：
  - 环境：Docker 容器 `cat-pgvector`（PostgreSQL 17.12 + pgvector 1.0.0，监听 `127.0.0.1:5432`）；向量走阿里云百炼 `qwen3.7-text-embedding-flash`（1024 维，原生接口，复用 `DASHSCOPE_API_KEY`）；启动日志 `[memory-store] PostgreSQL+pgvector 已连接（halfvec(1024) + HNSW，embedding=qwen3.7-text-embedding-flash）`、`[embedding] 云端模型可用 qwen3.7-text-embedding-flash（1024 维）`；`/health` 返回 `"memory":"pgvector+qwen3.7-text-embedding-flash"`；`memory_meta` 记录 `embedding_model=qwen3.7-text-embedding-flash:1024`；
  - 抽取（真实 DeepSeek + 云端 embedding）：测试设备说“我叫小张，常住深圳，我不吃辣，我养了一只叫豆豆的猫。” → 异步抽取 4 条入库（每条 1024 维，`vector_dims(embedding)=1024`）；
  - 跨会话语义召回：写入一条 importance=3 的“用户喜欢在周末去爬山”（云端 embedding 入库）后，新会话问“我周末一般喜欢做什么？” → 回答“你周末一般喜欢去爬山…”（importance=3 不在常驻 profile，走的是云端向量 + pgvector 相似度召回）；
  - 记忆使用规则强化：测试“我下个月什么计划”发现模型只查了日历并回复“只能查某一天，没有日程”，没有提记忆里“用户计划下个月去日本大阪旅行”；已强化注入提示（明确：笼统问计划/安排且日历没查到时必须结合相关记忆回答，并说“你之前提到过…”）。复测同一问题（模拟日历返回 2027-01-01 无日程）→ 回答“日历里 1 月 1 日暂时没有记录。你之前提到过，计划下个月去日本大阪旅行…”，并提示可帮忙记成日程/提醒；
  - 阈值校准（云端实测）：相关查询余弦相似度 0.556~0.676（宠物→猫 0.676 / 住哪→深圳 0.656 / 名字→小张 0.650 / 饮食忌口→不吃辣 0.556 / 周末→爬山 0.667），不相关最高 0.570（宠物→小张）、“今天天气”最高 0.474；据此把 `MEMORY_MIN_SIMILARITY` 定为 0.52；
  - 冲突更新（逻辑未变，此前本地模型时代验证）：说“我上个月搬到上海了” → 模型输出 `replaces` 覆盖旧条目；`POST /api/memory/delete` 删除 1 条 / 清空全部后新会话不再记起；
  - MuMu 界面：左上角 ☰ 打开侧栏 → 点「🧠 长期记忆」→ 底部面板显示记忆（内容、类型、时间），点右侧「删除」弹系统确认框，确认后面板与数据库同步；底部红色「清空全部（N）」可用；空列表提示“还没有长期记忆…”；
  - 已移除本地 Ollama 依赖：`docker-compose.yml` 不再包含 `ollama` 服务/数据卷，`embeddings.ts` 只调用云端 API；

- **Redis 外部结果缓存 + 限流/配额（已实际验证，本机 Redis 5.0.14 @ 127.0.0.1:6379）**：
  - 连接：启动日志 `[redis] 已连接 redis://127.0.0.1:6379（外部结果缓存 + 限流/配额）`，`/health` 返回 `"redis":"on"`；
  - 搜索结果缓存：同一问题“深圳今天天气怎么样”（联网搜索开启）跑两次 → 第一次 3767ms（真实 `web_search` + `maps_weather`），第二个新会话 2137ms，服务端日志出现 `[cache] hit search：深圳天气`、`[cache] hit map maps_weather`；Redis 生成 `cat:cache:search:v1:<sha1>`（TTL 600s）与 `cat:cache:map:v1:maps_weather:<sha1>`（TTL 1800s）；
  - 地图缓存：`maps_geo` 结果缓存（TTL 7 天）命中时回填“坐标→地名”，实测缓存命中后新进程生成的驾车链接仍带 `sname=深圳北站`；`maps_direction_driving` 第二次直接命中缓存（0ms）；
  - 分钟限流：临时 `RATE_LIMIT_PER_MINUTE=2`，同一 deviceId 连续 3 次 `/api/chat` → 第 3 次返回 HTTP 429、`Retry-After: 5`、`{"error":"请求太频繁了：每分钟最多 2 次，请 5 秒后再试。"}`；
  - 每日配额：临时 `RATE_LIMIT_PER_MINUTE=0 RATE_LIMIT_PER_DAY=2` → 第 3 次 429 `{"error":"今天的对话次数已达上限（2 次），明天再来吧。"}`；
  - 搜索配额：临时 `SEARCH_DAILY_QUOTA=1`，连续问“上海今天天气怎么样”“北京今天天气怎么样” → 第 1 次 `web_search` 成功；第 2 次 `web_search` 工具结果为 `ok=false：联网搜索配额已用完`，模型如实说明并改用 `maps_weather` 回答；Redis `cat:quota:search:day:2026-12-29`=2；
  - fail-open：把 `REDIS_URL` 指向不可达端口启动临时实例 → `/health` 为 `"redis":"off"`，连续两次请求（限流设为 1/min）都正常回复、不触发 429；
  - 测试用的缓存/计数键与测试会话、测试记忆均已清理；
- **语音输入（按住说话 → 识别 → 发送，已实际验证，MuMu + Android 真机）**：
  - MuMu 里点声音图标切到语音模式，首次按住弹出系统麦克风权限（Expo Go 录音）→ 允许后按住约 1.6s 松开：后端日志 `[asr] 识别成功（2 字，language=zh）`（MuMu 无真实麦克风，录到环境音识别为“嗯。”），App 自动把识别文本作为用户消息发出（气泡“嗯。”）→ 助手正常流式回复并带参考来源；键盘图标切回文字模式正常。
  - **Android 真机（Expo Go，连接云端 `http://<公网IP>:8787`）实测跑通语音**：按住说话 → 麦克风权限允许 → 录音（expo-audio，m4a/AAC）→ 松开后经后端 `/api/asr/transcribe` 调 `qwen3-asr-flash` 识别 → 文本正常返回并自动作为消息发送，真机麦克风识别效果正常；
  - 修复：权限弹窗期间松手导致 `prepareToRecordAsync` 报 `AudioRecorder has already been prepared`，已在松手/失败路径 reset recorder 并对 `already been prepared` 自动 stop 重试；m4a/AAC 音频经后端 `qwen3-asr-flash` 识别正常
- **语音识别 ASR（已实际验证）**：`server/.env` 填入 `DASHSCOPE_API_KEY`（`ASR_MODEL=qwen3-asr-flash`）后，用 Windows SAPI 生成中文测试音频（“今天深圳天气怎么样”，131KB wav）：
  - `curl -X POST -F "audio=@asr_test.wav" http://127.0.0.1:8787/api/asr/transcribe` → `{"ok":true,"text":"今天深圳天气怎么样？","language":"zh","model":"qwen3-asr-flash"}`；
  - JSON base64 方式同样返回 200 和相同文本；
  - 空入参返回 400 `{error:'缺少音频数据…'}`；
  - 说明：百炼 `qwen3-asr-flash` 走 HTTP 非实时（DashScope 多模态生成接口），不是 WebSocket；Key 有效（compatible-mode `/models` 200）；
- **每日一句（已实际验证）**：MuMu 打开空会话（欢迎页）显示浅蓝底卡片「今天是12月29日，星期二，新的一天，愿你心里有光，眼里有景，忙有所值，闲有所趣，所求皆如愿，所行皆坦途。」，日期/星期按本机日期生成，4 个建议按钮与输入框都完整可见；
- **参考来源折叠块（已实际验证）**：MuMu 里“黎曼猜想”回答末尾自动显示收起的「参考来源 · 5 条  展开 ▼」，点一下展开显示 5 条来源（含可点链接）且按钮变「收起 ▲」，再点收回（截图字节数恢复一致）；
- **会话持久化（已实际验证）**：服务端发一条消息后 `server/data/sessions/<sessionId>.json` 生成（含 user/assistant 消息与 `at` 时间戳）；**重启后端**后同一 sessionId 追问“我最喜欢的城市是哪里？”仍能答出上一轮说过的“杭州”，文件累计 4 条消息；客户端在 MuMu 上发“今天有什么安排”后 **force-stop Expo Go 再重开**，对话（含工具卡片与回答）从本地恢复；客户端用的 sessionId 与服务端落盘文件一致；
- **对话记录管理 + 左侧可收起栏（默认收起 / 卡片标题 / 搜索 / 选择模式 / 上下收起，已实际验证）**：对话页左上角圆形 ☰、右上角浅蓝「＋ 新对话」。点 ☰ 滑出抽屉：顶部留白行只有右上角双横线图标，第二行是灰色圆角卡片「对话记录」（右侧 ⌃/⌄ 对齐右边缘；标题不带数量）；**默认收起**显示「对话记录 ⌄」和「🧠 长期记忆 ›」两张同宽同款卡片；点卡片展开后卡片样式不变（箭头变 ⌃），下方是搜索框 + 右侧圆形选择按钮 + 会话列表；点 ⌃ 或卡片收起；输入“zzz”显示“没有找到相关对话 / 找到 0 条对话”和清除按钮；选择模式标题变「选择对话」+ 圆形 ✕，每行勾选框，勾选后底部「删除（N）」变红；点「🧠 长期记忆」收起侧栏并打开记忆面板；点双横线图标/遮罩关闭；切换会话后自动收起；删除走确认框并调 `/api/sessions/delete` 清理服务端文件；旧版单会话数据自动迁移；
- **服务器部署检查（已实际验证）**：`npm run build` 通过；`docker build ./server` 成功（279MB，node:22-alpine）；用真实 `server/.env` 启动容器后 `/health` 返回 `deepseek:deepseek-chat / search deepseek / map amap-mcp / memory pgvector+<embedding模型>`（现已切到云端 `qwen3.7-text-embedding-flash`），真实 `/api/chat` 正常回复，记忆抽取入库、`/api/memory` 与容器内 healthcheck（`wget`）均正常；`docker compose config -q` 通过。embedding 云端调用失败时，事实仍入库（无向量）并自动跳过语义召回，聊天不受影响。检查中发现并修复：`server/.env` 的 `DEEPSEEK_API_KEY`、`AMAP_MCP_KEY` 值带首尾空白，导致 Docker `--env-file` 注入后 DeepSeek 返回 401（本地 Node 解析会 trim 所以之前未暴露），已规范化本地 `.env`；
- **阿里云部署（已实际验证，轻量应用服务器 2C1G + 2G swap）**：
  - 因服务器拉 Docker Hub 慢/SSH 易断，采用本地构建 + 传镜像：本地 `docker build -t cat-server:latest ./server`，`docker save cat-server:latest pgvector/pgvector:pg17 redis:7-alpine | gzip > cat-images.tar.gz`（约 241MB）；scp 到服务器后 `gunzip -c cat-images.tar.gz | docker load`，`cd ~/cat && docker compose up -d --no-build`；
  - `docker compose ps`：`cat-api-1`（cat-server:latest，0.0.0.0:8787→8787）、`cat-pgvector-1`（healthy）、`cat-redis-1`（healthy），api 借助 `depends_on` 等 pgvector/redis healthy 后再启动；
  - 外网 `curl http://<公网IP>:8787/health` → `{"ok":true,"llm":"deepseek:deepseek-chat","mock":false,"search":"deepseek","map":"amap-mcp","memory":"pgvector+qwen3.7-text-embedding-flash","redis":"on"}`；启动瞬间 curl 可能遇到一次 `Connection reset`（api 还没监听完，几秒后正常）；
  - 手机端：`mobile/.env` 写 `EXPO_PUBLIC_API_BASE=http://<公网IP>:8787`（用 Metro 不传环境变量重启后，抓取 Android bundle 确认内嵌该地址）；MuMu 里连接成功（顶部 `deepseek:deepseek-chat`），点「今天有什么安排」→ 云端 `/api/sessions` 出现新会话，回答流式返回并带“参考来源 · 5 条”；
  - 服务器为全新库，长期记忆为空；集群由 `api + pgvector + redis` 三容器组成（无 Ollama），`server/.env` 填 `DEEPSEEK_API_KEY` / `DASHSCOPE_API_KEY` / `AMAP_MCP_KEY` 即可；
- **未验证项**：① Caddy 域名 HTTPS（未绑定域名，IP+HTTP 已部署验证）；`docker compose up -d --build` 在服务器上的完整构建（本次用本地预构建镜像 + `--no-build` 规避拉镜像慢）；② iOS 真机/模拟器（缺 Mac，代码为 expo-calendar 通用写法，未实测）；③ Web 端不支持系统日历（日程页会显示提示）；④ Tavily / 博查 / Serper 三种带 Key 的搜索源只按官方接口格式实现，未用真实 Key 实测；⑤ 高德 URI 的 `t` 值已在 MuMu 高德上实测：0 驾车、1 公交、2 步行、3 骑行、4 火车（12306 车次页）、5 客车、6 网约车、7 货车、8 驾车变体、9 驾车避限行、10 飞机（单程/往返航班页）、11 摩托车、12 新能源、13 代驾、14 拼车；⑥ 长途的火车/航班文字信息依赖 `web_search`（DeepSeek Search API）与模型已有知识，航班实时票价不保证能查到，回答会如实说明，但 `t=4` / `t=10` 的高德查询链接可以直接打开对应页面；⑦ 云端部署后的长期记忆/语音只在本地跑过真实用例，云端库目前为空、待实际写入验证。

## 已知限制

- 会话历史**持久化**：服务端每个会话落盘在 `DATA_DIR/sessions/<sessionId>.json`（Docker 里是 `cat-data` 卷的 `/data/sessions`），每条消息带 `at` 时间戳；长期记忆独立存放在 PostgreSQL 的 `memories` 表（不随会话文件删除，可在 App 记忆面板里删/清空）；发给模型的上下文仍是最近 40 条（`MAX_HISTORY`），落盘最多保留 500 条
- 客户端把多会话列表与当前会话存到本地 AsyncStorage（`cat.chat.conversations.v2` / `cat.chat.activeId.v2`，旧版单会话 `cat.chat.items.v1` / `cat.chat.sessionId.v1` 首次启动自动迁移）；`deviceId` 存在 `cat.deviceId.v1`；重开 App 或热更新后自动恢复对话并接着用同一个 sessionId
- 挂起中的工具调用轮次（`pendingRuns`）仍只在内存里，10 分钟过期；服务重启会丢弃“等待手机执行工具”的那一轮（已完成的对话不受影响）
- 对话记录管理为单设备本地存储（`cat.chat.conversations.v2`）：多会话列表/切换/勾选删除/新建对话已支持，删除会同时清理服务端 `data/sessions` 里的会话文件；暂未做跨设备同步、云端会话列表拉取（`GET /api/sessions` 已提供接口，客户端目前只用于删除）
- 工具在手机端执行，因此 **Web 端无法使用日程功能**（会提示到 Android / iOS 上运行）
- 没有工具确认门禁（写操作直接执行）、无鉴权、CORS 全开；有 Redis 限流/配额但仅按 `deviceId`（可被改 deviceId 绕过，Redis 不可用时 fail-open）
- 联网搜索默认走 DeepSeek 官方 Search API，按成功请求计费（¥5 / 1,000 次，单次约 ¥0.005），账号级 QPS 100；`SEARCH_PROVIDER=off` 可关闭搜索；也可切换为 Tavily / 博查 / Serper
- 高德地图 MCP 依赖 `AMAP_MCP_KEY`（Web 服务 Key）与高德开放平台的免费配额；地图 MCP 是远程服务，受限流/不可用影响时本轮会自动退回不带地图工具的对话
- `get_current_location` 依赖 `expo-location`：Android 上需要 Google Play 服务，MuMu（无 GMS）取不到定位时会保底反问出发地；真机/有 GMS 的设备上用 GPS 位置，WGS-84 → GCJ-02 的转换在客户端完成
- 提醒实现为“系统日历事件 + 到点提醒（alarm）”，依赖系统日历/时钟的通知权限
- 第三方日历 App 是否显示 Cat 日历里的日程取决于其自身同步机制（例如 Fossify Calendar 使用自己的本地同步库，不实时读 CalendarProvider）
- 长期记忆的边界：按 `deviceId` 隔离（App 重装/清空数据后视为新用户），无鉴权——知道 `deviceId` 即可读写对应记忆；只抽取稳定事实/偏好/事件/待办（每轮最多 5 条），未做全量会话摘要（`summary` 字段仍预留）；冲突更新依赖模型输出 `replaces` + 0.92 相似度合并；embedding 走云端（记忆文本会发给阿里云百炼），查询侧超时 8s，失败/超时会跳过语义召回（仍注入 profile，事实照常入库）；切换 `EMBEDDING_MODEL`/`EMBEDDING_DIM` 时启动会自动清空旧向量（`memory_meta` 检测模型变化）并按需迁移 `embedding` 列；向量列用 `halfvec`（HNSW 对 `vector` 最多 2000 维）
- Redis 限流/配额：按 `deviceId` 计数（无鉴权，客户端换 `deviceId` 可绕过；无合法 `deviceId` 时按 IP）；Redis 不可用时 fail-open 放行；外部结果缓存为演示级——搜索缓存按「查询+条数」不区分搜索提供方，时效性强的数据最多滞后一个 TTL（搜索 10 分钟、天气 30 分钟、路线 5 分钟）；Embedding/记忆相关的 Redis 扩展（如待执行轮次持久化）尚未接入
- 语音输入已打通并在 Android 真机验证（expo-audio 录音 m4a → 后端 `/api/asr/transcribe` → 阿里云 qwen3-asr-flash → 自动发送）；限制：松开后才识别（非实时上屏，长语音需整段等待）、Web 端不支持录音、MuMu 模拟器无真实麦克风时可能把环境音识别成语气词（真机识别正常）；分享入口、小组件等未实现

## 后续可加（按优先级）

1. 写操作确认卡片 + 审计日志
2. 工具调用 trace 持久化 + Debug 页面（token / 延迟 / 成本）
3. 语音播报（系统 TTS）/ 实时语音识别（qwen3-asr-flash-realtime）
4. 主动提醒 / 每日简报（本地通知）
5. 20–30 条评测脚本（路由、工具选择、时间解析）
