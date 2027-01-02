# Cat · 手机端个人助理 Agent

手机端个人助理：客户端 **Expo（React Native + TypeScript）**，后端 **Hono + Node（TypeScript）**，对话模型 **DeepSeek（OpenAI 兼容接口）**，**手写 Agent 循环**，可用 **EAS/本地打独立 APK**（不依赖 Expo Go）。

- **工具分两类执行**：日历工具（`create_reminder`、`create_calendar_event`、`list_today_schedule`）在手机端由 `expo-calendar` 读写**系统日历**（Android CalendarProvider / iOS EventKit）；`get_current_location` 在手机端用 `expo-location` 取 GPS；`web_search` 与高德地图 MCP 工具在服务端执行
- **可挂起的两段式 Agent 循环**：服务端发现手机端工具调用后发 `tool_pending` 并挂起，App 执行完工具再调 `/api/chat/resume` 回传结果，服务端继续流式回答（单轮步数上限 10 步）；挂起轮次存 Redis（`cat:run:v1:<runId>`，10 分钟 TTL，未配 Redis 时回退内存），服务重启/重新部署后可继续 `/api/chat/resume`
- **长期记忆**：PostgreSQL + **pgvector**（`halfvec(1024)` + HNSW）+ 阿里云百炼 **qwen3.7-text-embedding-flash** 云端向量，异步抽取/按设备隔离/可在 App 内查看删除
- **联网搜索**：默认 DeepSeek 官方 Search API（复用 `DEEPSEEK_API_KEY`），可切 Tavily / 博查 / Serper；输入框上方有「联网搜索」开关，开启时本轮强制搜索
- **高德地图 MCP**：地址解析、地点/周边搜索、驾车/公交/步行/骑行路线、天气 8 个工具 + `amapuri://` 导航链接（按距离推荐出行方式，长途自动附火车/飞机链接）
- **语音输入**：按住说话 → `expo-audio` 录音 → 后端代理阿里云 `qwen3-asr-flash` 识别 → 识别文本自动发送（Android 真机已验证）
- **Redis**：外部结果缓存（搜索/地图）+ 按设备对话限流 + 全局每日搜索配额；未配置或故障时 fail-open
- 没配 `DEEPSEEK_API_KEY` 时自动进入**离线 mock 模式**，不花钱也能跑通全链路
- 已内置 Docker 部署编排：`api` + `pgvector` + `redis` + 可选 `caddy`（域名 HTTPS 已实际验证）

## 一、功能截图

以下均为 **MuMu 模拟器实际运行截图**，后端部署在阿里云服务器（api + pgvector + redis），对话 / 向量 / 语音识别 / 搜索 / 地图均走云端（DeepSeek / qwen3.7-text-embedding-flash / qwen3-asr-flash / 高德 MCP）。

<table>
<tr><td align="center"><img src="docs/screenshots/01-welcome.png" width="280" /><br/><sub>欢迎页：每日一句 + 建议按钮（联网搜索开启）</sub></td><td align="center"><img src="docs/screenshots/02-chat-weather.png" width="280" /><br/><sub>聊天问答：工具调用折叠组 + 流式回答 + 参考来源折叠</sub></td></tr>
<tr><td align="center"><img src="docs/screenshots/03-sources-expanded.png" width="280" /><br/><sub>参考来源展开：来源链接可点、「收起 ▲」、Agent 步数/耗时</sub></td><td align="center"><img src="docs/screenshots/04-tools-expanded.png" width="280" /><br/><sub>工具调用组展开：联网搜索 + 地图·天气查询明细卡片</sub></td></tr>
<tr><td align="center"><img src="docs/screenshots/05-chat-memory.png" width="280" /><br/><sub>长期记忆生效：问“我下个月什么计划”结合记忆提到日本大阪旅行</sub></td><td align="center"><img src="docs/screenshots/06-drawer-collapsed.png" width="280" /><br/><sub>左侧栏默认收起：「对话记录 ⌄」+「🧠 长期记忆 ›」两张卡片</sub></td></tr>
<tr><td align="center"><img src="docs/screenshots/07-drawer-expanded.png" width="280" /><br/><sub>左侧栏展开：搜索框、选择按钮、会话列表（当前/切换）</sub></td><td align="center"><img src="docs/screenshots/08-select-mode.png" width="280" /><br/><sub>选择对话模式：勾选后底部「删除（1）」变红、可全选</sub></td></tr>
<tr><td align="center"><img src="docs/screenshots/09-search.png" width="280" /><br/><sub>搜索对话内容：无结果空态「没有找到相关对话」+ 清除按钮</sub></td><td align="center"><img src="docs/screenshots/10-memory-panel.png" width="280" /><br/><sub>长期记忆面板：4 条记忆 + 逐条删除 + 清空全部</sub></td></tr>
<tr><td align="center"><img src="docs/screenshots/11-voice-mode.png" width="280" /><br/><sub>语音输入：按住 说话 + 键盘切换按钮（expo-audio 录音）</sub></td><td align="center"><img src="docs/screenshots/12-schedule.png" width="280" /><br/><sub>日程页：来自系统日历（15:00–18:00 和王总开会，可删除）</sub></td></tr>
</table>

## 二、功能说明

### 聊天与流式输出
- 对话页顶部：标题「Cat」+ 副标题「手机个人助理 · 日程与提醒」+ 右上角当前模型标签（如 `deepseek:deepseek-chat`）
- SSE 流式输出（`delta` 增量），回答底部显示 `Agent N 步 · X.Xs`
- 工具调用以折叠卡片组展示（「工具调用 · N 个 / 全部完成 / 收起」），展开可见每个工具的入参与结果摘要
- 回答末尾的“参考来源 / 参考资料 / 资料来源 / 信息来源”自动抽成默认收起的折叠块（「参考来源 · N 条 + 展开 ▼」），展开后来源链接可点

### 每日一句
空会话欢迎页（“你好，我是 Cat”）标题下方显示每日一句卡片，日期/星期取手机本地时间，寄语目前为固定文案。

### 联网搜索开关
输入框上方有「🌐 联网搜索（开启 / 关闭）」胶囊按钮，默认开启：
- 开启：本轮强制先调用 `web_search` 至少一次（提示词 + 首步 `tool_choice` 双保险，上游不支持对象形式时自动退回 `auto` 重试）
- 关闭：请求带 `webSearch: false`，服务端不下发 `web_search` 工具，模型如实告知并提示用户打开按钮

### 可收起左侧栏（DeepSeek 手机端风格）
对话页左上角圆形 ☰ 按钮，右上角浅蓝「＋ 新对话」按钮（唯一的新对话入口）。点 ☰ 左侧滑入抽屉（约 82% 宽 + 半透明遮罩）：
- 顶部一行留白、右上角双横线（一长一短）收起图标；点它或遮罩关闭
- 第二行灰色圆角卡片「对话记录」（右侧 ⌃/⌄ 对齐右侧），**默认收起**
- 收起时显示「对话记录 ⌄」+「🧠 长期记忆 ›」两张同款卡片
- 点「对话记录」展开（卡片样式不变、箭头变 ⌃），下方依次是搜索框 + 右侧圆形「选择」按钮、会话列表；再点收起
- 搜索框“搜索对话内容…”按标题和消息正文过滤（带清除按钮，底部显示“找到 N 条 / 共 N 条对话”，无结果显示“没有找到相关对话”）
- 「选择」进入选择模式：标题变「选择对话」+ 右侧圆形 ✕，每行勾选框，底部「全选 / 🗑 删除（N）」，删除前系统确认，同时清理服务端会话（PostgreSQL 或回退文件）
- 点「🧠 长期记忆」先收起侧栏再弹出记忆面板；点遮罩/双横线/切换会话/新建对话后自动收起

### 长期记忆（PostgreSQL + pgvector + 云端向量）
- 每轮回答结束后**异步**让 DeepSeek 从本轮“用户 + 助手”对话抽取稳定信息（事实/偏好/事件/待办，每轮最多 5 条），写入 pgvector；不阻塞回复
- 写入：新记忆与已有记忆向量相似度 ≥0.92 或文本完全相同则合并更新；模型输出 `replaces` 时覆盖旧记忆（如搬家、改偏好）
- 注入：每轮请求前，importance≥4 的结构化 profile 常驻 system prompt；其余用**云端向量 qwen3.7-text-embedding-flash** 对用户问题做语义召回（余弦相似度 ≥0.52，top 5）按需注入
- 按客户端 `deviceId`（AsyncStorage `cat.deviceId.v1`）隔离
- App 内「🧠 长期记忆」面板可查看、逐条删除、清空全部（硬删除）
- 未配置 `DATABASE_URL` 或 embedding 不可用时自动降级（记忆仍可入库、聊天不受影响）

### 高德地图 MCP
- 服务端用官方 `@modelcontextprotocol/sdk`（Client + StreamableHTTPClientTransport）连接 `https://mcp.amap.com/mcp`，懒加载、失败重连、工具列表缓存 10 分钟
- 只暴露 8 个工具：`maps_geo`、`maps_text_search`、`maps_around_search`、`maps_direction_driving`、`maps_direction_transit_integrated`、`maps_direction_walking`、`maps_direction_bicycling`、`maps_weather`
- 路线工具执行后服务端生成 `amapuri://route/plan/?...&t=<0驾车|1公交|2步行|3骑行|4火车|10飞机>` 链接附在工具结果里，App 显示为「打开高德地图导航」，点击唤起高德对应出行方式页面
- 按距离推荐方案（≤3km 步行+骑行；3–15km 骑行/公交/驾车中选 2–3 种；15–100km 公交+驾车；>100km 或驾车>2h 必补火车/飞机方案并用 `web_search` 查车次/航班）
- 全程 ≥100 公里时自动追加 `t=4`（火车票）和 `t=10`（飞机票）查询链接
- 用户没说出发地/“附近”时先调手机端 `get_current_location`（WGS-84 → GCJ-02），定位不可用时如实反问

### Redis：缓存 + 限流/配额
- 外部结果缓存：`web_search`（规范化 query+count，默认 600s，命中不消耗搜索配额）；高德工具（geo 7 天、weather 30 分钟、搜索 1 小时、路线 5 分钟），只缓存成功结果
- 对话限流：按 `deviceId`（无合法 deviceId 时按 IP）固定窗口，分钟 20 次 / 天 300 次，超限 HTTP 429 + `Retry-After` + 中文错误（App 气泡直接显示）
- 全局每日搜索配额默认 500 次（仅真实搜索时计数）
- Redis 用 `ioredis`，`enableOfflineQueue:false`，未配置/断线时缓存与限流自动跳过（fail-open）

### 语音输入（按住说话）
- 输入区右侧圆形描边图标按钮（Ionicons 声音 / 键盘切换），发送按钮为圆形蓝色上箭头
- 语音模式显示「按住 说话」通栏按钮；按住 ≥0.4s 松开触发识别，过短提示“按住说话，松开结束”
- 按住时 `expo-audio` 录音（HIGH_QUALITY，Android m4a/AAC，首次弹麦克风权限），松开后 base64 → `mobile/src/asr.ts` → 后端 `POST /api/asr/transcribe` → 阿里云百炼 `qwen3-asr-flash`（HTTP 非实时，Key 只在服务端）→ 识别文本自动作为用户消息发送
- 权限弹窗期间松手 / 快速松手做了 reset 处理，不会留下已 prepare 的 recorder（`already been prepared` 自动 stop 重试）

### 日程页
- 顶部标签「对话 / 日程」切换；日程页读取**系统日历**当天的日程/提醒，支持 `‹ ›` 前后切日期与“回到今天”，可删除
- 今天无安排时提示“明天有 N 项安排”快捷入口
- Web 端不支持系统日历，日程页会提示到 Android / iOS 运行

### 离线 mock 模式
未配置 `DEEPSEEK_API_KEY`（或 `LLM_MODE=mock`）时使用 `server/src/llm/mock.ts` 的规则模拟，含“搜索/最新/新闻/天气”等词也会触发 `web_search`，整条链路（含挂起/回传）可离线联调。

## 三、目录结构

```
.
├── mobile/                  # Expo（React Native + TypeScript，SDK 58 / RN 0.88）
│   ├── App.tsx              # 顶栏 + 标签页（对话 / 日程）
│   ├── app.json             # 应用名 Cat、包名 com.cat.assistant、expo-calendar / expo-audio 插件与权限文案
│   ├── assets/              # 应用图标（icon.png、自适应前景/背景、splash、favicon）
│   ├── .env.example
│   └── src/
│       ├── api.ts           # fetch + SSE 解析 + /api/chat、/api/chat/resume、/api/sessions、/api/memory；429 JSON error 直接展示
│       ├── chat-store.ts    # 本地多会话存储（AsyncStorage：conversations + activeId，旧单会话自动迁移）
│       ├── device.ts        # 设备标识 deviceId（长期记忆按它隔离用户）
│       ├── asr.ts           # 语音识别：transcribeAudio() 上传音频到后端
│       ├── calendar.ts      # expo-calendar 读写系统日历 + 手机端日历工具执行器
│       ├── location.ts      # expo-location 取当前位置（WGS-84 → 高德 GCJ-02）
│       ├── config.ts        # API_BASE（EXPO_PUBLIC_API_BASE）
│       ├── theme.ts
│       └── screens/
│           ├── ChatScreen.tsx      # 流式对话、工具卡片、参考来源折叠、每日一句、按住说话、左侧栏、记忆面板
│           └── ScheduleScreen.tsx  # 系统日历的今日日程/提醒，可删除
├── server/                  # Hono + Node + TypeScript
│   ├── src/
│   │   ├── index.ts         # 路由入口
│   │   ├── config.ts        # 环境变量读取
│   │   ├── agent.ts         # 可挂起的 Agent 循环（startRun / resumeRun），注入长期记忆、结束后异步抽取
│   │   ├── tools.ts         # 工具 Schema + 手机端工具名单
│   │   ├── server-tools.ts  # 服务端工具（web_search + 高德 MCP 适配）+ Redis 缓存 + 搜索配额
│   │   ├── session-store.ts # 会话历史：PostgreSQL（sessions / session_messages）；未配 DATABASE_URL 时回退 data/sessions/*.json，启动时自动导入旧 JSON
│   │   ├── memory.ts        # 长期记忆：异步抽取 / 冲突覆盖 / 注入构造
│   │   ├── memory-store.ts  # PostgreSQL + pgvector：memories 表（halfvec(1024)+HNSW）、memory_meta
│   │   ├── embeddings.ts    # 云端向量：阿里云百炼 qwen3.7-text-embedding-flash
│   │   ├── redis.ts / cache.ts / limiter.ts   # Redis 连接、结果缓存、限流与配额
│   │   ├── mcp.ts           # 高德地图 MCP 客户端（@modelcontextprotocol/sdk）
│   │   ├── search.ts        # 搜索提供方：deepseek（默认）/ tavily / bocha / serper / off
│   │   ├── run-store.ts     # 挂起轮次存储：Redis（cat:run:v1:<runId>，TTL 10 分钟）+ 内存副本/回退
│   │   ├── time.ts          # 北京时间处理
│   │   ├── types.ts
│   │   └── llm/
│   │       ├── deepseek.ts  # DeepSeek 流式 + tool_calls 解析
│   │       ├── mock.ts      # 无 Key 时的规则模拟
│   │       └── index.ts
│   ├── Dockerfile
│   ├── .dockerignore
│   └── .env.example
├── deploy/Caddyfile         # HTTPS 反代（SSE 不缓冲）
├── docker-compose.yml       # api + pgvector + redis + 可选 caddy
├── docs/screenshots/        # README 截图
└── README.md
```

## 四、本地跑起来

### 1. 启动后端

```bash
cd server
npm install
cp .env.example .env
# 方式 A（离线 mock，不花钱）：保持 DEEPSEEK_API_KEY 为空，或写 LLM_MODE=mock
# 方式 B（真实模型）：编辑 .env，填 DEEPSEEK_API_KEY=sk-xxx
#   想启用长期记忆/语音/地图，再填 DASHSCOPE_API_KEY（embedding + ASR 共用）、AMAP_MCP_KEY
npm run dev
```

Windows PowerShell 用 `Copy-Item .env.example .env` 代替 `cp`。

启动后访问 `http://localhost:8787/health`，应返回 `{"ok":true,"llm":"mock",...}` 或 `"llm":"deepseek:deepseek-chat"`。

**可选依赖（不配也能聊天）**：
- 长期记忆：本地起 `pgvector/pgvector:pg17`，`DATABASE_URL` 指向它；向量走云端（`DASHSCOPE_API_KEY`），无需本地模型
- 缓存/限流：本地起 Redis，`REDIS_URL` 指向它

### 2. 启动客户端（开发模式）

```bash
cd mobile
npm install
cp .env.example .env      # 按需修改 EXPO_PUBLIC_API_BASE
npx expo start
```

| 运行方式 | 操作 | 默认后端地址 |
|---|---|---|
| Android 模拟器（如 MuMu） | 见下方“MuMu 运行方式” | `http://10.0.2.2:8787` |
| iOS 模拟器 | 按 `i` | `http://localhost:8787` |
| 真机（Expo Go 扫码） | 手机与电脑同一 Wi-Fi，`mobile/.env` 填电脑局域网 IP | 手动配置 |
| Web | 按 `w` | `http://localhost:8787`（Web 不支持系统日历，日程页会提示） |

**MuMu 运行方式**：

```bash
adb connect 127.0.0.1:16384
adb -s 127.0.0.1:16384 reverse tcp:8081 tcp:8081
adb -s 127.0.0.1:16384 reverse tcp:8787 tcp:8787
cd mobile && npx expo start --port 8081
adb -s 127.0.0.1:16384 shell am start -a android.intent.action.VIEW -d "exp://127.0.0.1:8081" host.exp.exponent
```

首次进入会弹系统日历权限；也可 `adb shell pm grant host.exp.exponent android.permission.READ_CALENDAR` 提前授权。

### 3. 试这几句

- `今天有什么安排`
- `明天下午三点和张总开会`
- `提醒我今晚八点吃药`
- `今天深圳天气怎么样`
- `从深圳北站到宝安机场怎么坐地铁`

预期：对话页出现“工具调用 · 创建/查询日程”等卡片（含结果摘要），随后是模型的自然语言确认；事件被写入**系统日历**，切到“日程”页读到的是系统日历里当天日程/提醒，可删除。

## 五、打包安装 APK（独立运行，不依赖 Expo Go）

> 已产出并验证：`cat-assistant-1.0.0.apk`（包名 `com.cat.assistant`，versionCode 1，minSdk 24，arm64-v8a + x86_64，约 44 MB）。APK 为 release 构建但沿用模板自带 debug keystore 签名，仅供自测安装；正式发布请生成自己的 keystore 并替换 `android/app/build.gradle` 的 signingConfig。

前置：Node 20+、JDK 17、Android SDK（`ANDROID_HOME`：platform-tools、platforms、build-tools、NDK 27.x、CMake 3.22.1）。Expo 45+ 需要 SDK 中的 `platforms/android-37` 对应的新版命名以 `sdkmanager` 列出的为准。

```bash
cd mobile
npx expo prebuild --platform android     # 生成 mobile/android（已 .gitignore）

# 配置要打进 APK 的后端地址（构建时内嵌进 JS bundle）
# Windows PowerShell: $env:EXPO_PUBLIC_API_BASE="https://api.example.com"
export EXPO_PUBLIC_API_BASE=https://api.example.com

cd android
./gradlew assembleRelease                # Windows 用 gradlew.bat
# 产物：android/app/build/outputs/apk/release/app-release.apk
adb install -r app-release.apk
```

要点：
- **架构**：`android/gradle.properties` 的 `reactNativeArchitectures` 控制打哪些 ABI。只给真机可设 `arm64-v8a`（约 25 MB）；MuMu 等 x86_64 模拟器需加上 `x86_64`（约 44 MB，两者都打则通用）
- **Windows 长路径**：CMake 给第三方库（如 safe-area-context）生成的对象目录路径可能超过 260 字符导致 `ninja: error: mkdir ... No such file or directory`。两种办法任选：
  1. 在 `android/app/build.gradle` 的 `android {}` 中加 `externalNativeBuild { cmake { buildStagingDirectory = file("<短路径>") } }`，并在 `defaultConfig { externalNativeBuild { cmake { arguments.add("-DCMAKE_OBJECT_PATH_MAX=200") } } }`；
  2. 开启系统长路径（管理员）：`reg add HKLM\SYSTEM\CurrentControlSet\Control\FileSystem /v LongPathsEnabled /t REG_DWORD /d 1` 后重启。
- **依赖镜像**（国内加速，可选）：`android/gradle/wrapper/gradle-wrapper.properties` 的 `distributionUrl` 可换腾讯云镜像；`~/.gradle/init.gradle` 可给 Maven 仓库注入阿里云镜像。缓存目录可通过 `GRADLE_USER_HOME`、`ANDROID_USER_HOME` 重定向到大盘。
- **应用图标**：`mobile/assets/icon.png`（1024）、`android-icon-foreground.png`（自适应前景，内容在安全区）、`splash-icon.png`、`favicon.png` 由 `app.json` 引用；`expo prebuild` 时生成各密度 `res/mipmap-*` 与 `splashscreen_logo`。改图标后重新 `prebuild` 或手动替换 `android/app/src/main/res` 下对应资源再打包。
- **启动过渡不放大图标**：Android 12+ 的系统启动页会默认把应用图标放大居中显示再缩放淡出。`android/app/src/main/res/values/styles.xml` 的 `Theme.App.SplashScreen` 改为 `windowBackground=@color/splashscreen_background`、`windowSplashScreenBackground=@color/splashscreen_background`、`windowSplashScreenAnimatedIcon=@drawable/splash_blank`（`res/drawable/splash_blank.xml` 为 1dp 透明形状）、`windowSplashScreenAnimationDuration=0`，启动时只显示纯色背景，不再出现放大的图标；`expo prebuild` 会重新生成这些文件，重新 prebuild 后需要再打一次补丁。

## 六、接口说明

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | `{ ok, llm, mock, search, map, memory, redis, sessions, pendingRuns, time }`；`memory` 为 `pgvector+<embedding模型>` 或 `off`，`redis` 为 `on`/`off`，`sessions` 为 `postgres`/`file`，`pendingRuns` 为 `redis`/`memory` |
| POST | `/api/chat` | body `{ sessionId?, message, webSearch?, deviceId? }`；返回 SSE 流；需要设备执行工具时以 `tool_pending` 结束本段；超限返回 HTTP 429 `{ error }`（分钟限流带 `Retry-After`） |
| POST | `/api/chat/resume` | body `{ runId, results: [{ id, ok, summary, message?, data? }] }`，回填手机端工具结果并继续同一轮 SSE |
| GET | `/api/sessions` | 列出服务端存储的会话摘要（sessionId、标题、消息数、更新时间；PostgreSQL 模式不裁剪消息数） |
| POST | `/api/sessions/delete` | body `{ ids: string[] }`，批量删除服务端会话（PostgreSQL 删 sessions + session_messages） |
| GET | `/api/memory?userId=<deviceId>` | 列出该设备的长期记忆 `{ enabled, ready, userId, memories: [...] }` |
| POST | `/api/memory/delete` | body `{ userId, ids? }`：传 `ids` 删指定记忆，不传清空该设备全部记忆 |
| POST | `/api/asr/transcribe` | 语音识别：multipart（`audio` 文件）或 JSON `{ audio: base64/dataURL, format?, language? }`；返回 `{ ok, text, language, model }`；未配 Key 503 / 音频过大 413 / 上游失败 502 |

SSE 事件（`event:` 名与 data 里的 `type` 一致）：

| 事件 | 数据 | 说明 |
|---|---|---|
| `meta` | `{ sessionId, llm }` | 本轮流开始，当前模型/provider |
| `delta` | `{ text }` | 回答的流式增量 |
| `tool_call` | `{ id, name, arguments }` | 模型决定调用工具 |
| `tool_pending` | `{ runId, calls }` | 本轮挂起，等 App 在手机端执行这些工具 |
| `tool_result` | `{ id, name, ok, summary }` | App 回传后服务端确认并转发工具结果 |
| `done` | `{ latencyMs, steps, usage? }` | 本轮流结束 |
| `error` | `{ message }` | 出错 |

一轮工具调用的时序：

```
App ──POST /api/chat──▶ 服务端（模型返回 tool_calls，发 tool_call + tool_pending 后结束本段）
App 用 expo-calendar / expo-location 执行工具
App ──POST /api/chat/resume──▶ 服务端（回填 tool 消息，再调模型，流式返回最终回答 + done）
```

curl 测试：

```bash
curl -N -X POST http://localhost:8787/api/chat \
  -H "Content-Type: application/json" \
  -d '{"message":"今天有什么安排"}'
```

## 七、工具定义

| 工具 | 执行位置 | 作用 | 参数 |
|---|---|---|---|
| `web_search` | 服务端 | 联网搜索获取实时信息 | `query`（短关键词）、`count?`（1–8，默认 5） |
| `maps_geo` / `maps_text_search` / `maps_around_search` / `maps_direction_driving` / `maps_direction_transit_integrated` / `maps_direction_walking` / `maps_direction_bicycling` / `maps_weather` | 服务端（高德 MCP） | 地址解析、地点/周边搜索、路线规划、天气 | 由高德 MCP `tools/list` 动态转成 ToolDef |
| `create_reminder` | 手机端 | 创建提醒 | `title`、`remind_at`（ISO 8601，带 `+08:00`） |
| `create_calendar_event` | 手机端 | 创建日程 | `title`、`start_at`，可选 `end_at`（缺省 1 小时）、`location`、`note` |
| `list_today_schedule` | 手机端 | 查询某天日程/提醒 | `date?`（`YYYY-MM-DD`，缺省今天） |
| `get_current_location` | 手机端（expo-location） | 获取手机当前位置（WGS-84 → 高德 GCJ-02） | 无 |

手机端日历策略（`mobile/src/calendar.ts`）：
- `requestCalendarPermissionsAsync`，拒绝则工具返回失败原因，由模型解释
- 优先可写、且 `isVisible`/`isSynced` 为真的日历；没有可写日历则自动创建一个本地日历 `Cat`
- 注意：旧版 `getEventsAsync` 只返回**可见日历**的事件，所以创建/选用日历必须保证 `isVisible`、`isSynced` 为真

## 八、配置说明（server/.env）

完整示例见 `server/.env.example`。**`KEY=VALUE` 不要带首尾空格或引号**（Docker `--env-file` 不 trim，带空格会导致 401/失效）。

| 分组 | 变量 | 说明 |
|---|---|---|
| 基础 | `PORT` / `HOST` / `DATA_DIR` | 默认 8787 / 0.0.0.0 / data（compose 固定 `/data`） |
| 对话 | `DEEPSEEK_API_KEY`、`DEEPSEEK_BASE_URL`、`DEEPSEEK_MODEL`、`LLM_MODE` | 无 Key 或 `LLM_MODE=mock` 进 mock；模型默认 `deepseek-chat` |
| 搜索 | `SEARCH_PROVIDER`（auto/deepseek/tavily/bocha/serper/off）+ 对应 `TAVILY_API_KEY` / `BOCHA_API_KEY` / `SERPER_API_KEY` | auto：有 `DEEPSEEK_API_KEY` 优先用 DeepSeek 官方 Search API，其次按配置的 Key 用 tavily→bocha→serper，都没有则 off |
| 地图 | `AMAP_MCP_KEY`、`MAP_MCP_URL?` | 高德开放平台「Web服务」Key；留空不启用地图工具 |
| 长期记忆 | `DATABASE_URL`、`DASHSCOPE_API_KEY`、`EMBEDDING_BASE_URL`、`EMBEDDING_MODEL`、`EMBEDDING_DIM`、`MEMORY_MIN_SIMILARITY`、`MEMORY_TOP_K`、`MEMORY_PROFILE_LIMIT` | `DATABASE_URL` 同时用于会话历史（`sessions` / `session_messages`）和长期记忆（`memories`）；留空则两处都关闭（会话回退本地 JSON）；embedding 默认 `qwen3.7-text-embedding-flash` / 1024 维 / `https://dashscope.aliyuncs.com`；`MEMORY_MIN_SIMILARITY=0.52`（实测校准）；切换模型/维度时启动会自动清旧向量 |
| Redis | `REDIS_URL`、`RATE_LIMIT_PER_MINUTE`、`RATE_LIMIT_PER_DAY`、`SEARCH_DAILY_QUOTA`、`CACHE_SEARCH_TTL_SEC` | 同时用于挂起轮次持久化（`cat:run:v1:*`）与缓存/限流；留空时挂起轮次回退内存、缓存与限流跳过（fail-open）；默认 20/min、300/day、500/day、600s |
| 语音 | `DASHSCOPE_API_KEY`（与 embedding 共用）、`ASR_MODEL`、`DASHSCOPE_BASE_URL?` | ASR 默认 `qwen3-asr-flash`，走百炼多模态生成接口（HTTP 非实时，45s 超时，音频上限 10MB） |

客户端 `mobile/.env`：`EXPO_PUBLIC_API_BASE`（不填时默认：iOS 模拟器/Web `http://localhost:8787`，Android 模拟器 `http://10.0.2.2:8787`）。

搜索计费参考：DeepSeek Search API 按成功请求计费，每 1,000 次 5 元，`count` 不影响价格；embedding 单价 0.000125 元/千 Token（新用户 100 万 Token/90 天免费额度）。

## 九、阿里云部署（Docker Compose）

### 准备
1. 阿里云轻量应用服务器或 ECS：2C1G 起（加 2G swap），推荐 2C2G；Ubuntu 24.04 或 Docker 镜像；记下公网 IP
2. 防火墙/安全组放行：`22`（建议仅自己 IP）；IP+HTTP 阶段放行 `8787`；域名 HTTPS 阶段放行 `80`、`443`
3. 安装 Docker 与 Compose：

```bash
sudo apt update
sudo apt install -y docker.io docker-compose-v2
sudo usermod -aG docker $USER    # 重新登录后生效
```

小内存机器先加 2G swap：

```bash
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile
sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

### 上传代码并配置

```bash
# 本地执行（server/.env 在 .gitignore 里不会随 git/scp 带上，需另外传）
scp -r server deploy docker-compose.yml <用户>@<服务器IP>:~/cat/
ssh <用户>@<服务器IP>
cd ~/cat/server && cp .env.example .env && vim .env
```

`server/.env` 至少填 3 个 Key：`DEEPSEEK_API_KEY`（对话）、`DASHSCOPE_API_KEY`（embedding + ASR 共用）、`AMAP_MCP_KEY`（高德 MCP）；`DATABASE_URL` / `REDIS_URL` / `EMBEDDING_*` 保持示例即可（compose 会覆盖为内网 `pgvector` / `redis` 与云端 embedding 地址）。

### 方式一：本地构建 + 传镜像（推荐，服务器无需等 Docker Hub）

```bash
# 本地（已装 Docker Desktop）
docker build -t cat-server:latest ./server
docker save cat-server:latest pgvector/pgvector:pg17 redis:7-alpine caddy:2-alpine | gzip -1 > cat-images.tar.gz
scp cat-images.tar.gz docker-compose.yml <用户>@<服务器IP>:~/cat/

# 服务器
cd ~/cat && gunzip -c ~/cat-images.tar.gz | docker load
docker compose up -d --no-build
docker compose ps                   # cat-api-1 / cat-pgvector-1 / cat-redis-1 均 healthy
curl http://127.0.0.1:8787/health   # 期望 deepseek:deepseek-chat / search:deepseek / map:amap-mcp / memory:pgvector+qwen3.7-text-embedding-flash / redis:on / sessions:postgres / pendingRuns:redis
```

也可以直接在服务器 `cd ~/cat && docker compose up -d --build`（1GiB 机器先加 swap）。compose 已为小内存限制：pgvector `shared_buffers=64MB、work_mem=4MB`，redis `maxmemory 64mb`；三容器空闲约 400–600MB，**2C1G + 2G swap 已实际跑通**。

手机端（或打包 APK 时）设置：

```
EXPO_PUBLIC_API_BASE=http://<服务器公网IP>:8787
```

### 方式二：域名 + HTTPS（推荐，已验证）

前提：域名 A 记录解析到服务器 IP；**大陆节点绑定域名需完成 ICP 备案**，不想备案可选香港/新加坡等地域（BGP 非中国优化机型通常「免备案」）。

```bash
cd ~/cat
DOMAIN=api.example.com docker compose --profile caddy up -d --build
```

Caddy 自动申请证书并反代到 `api:8787`（`flush_interval -1` 保证 SSE 立即刷出），外网 `https://api.example.com/health` 返回 200。手机端/APK 设置：

```
EXPO_PUBLIC_API_BASE=https://api.example.com
```

启用 Caddy 后建议在阿里云防火墙关闭 8787 公网访问。

### 常用运维

```bash
docker compose ps                # 状态
docker compose logs -f api       # 日志
docker compose restart api       # 改 .env 后重启 api
docker compose up -d --build     # 改代码后重建
docker compose down              # 停止并删除容器（数据卷保留；-v 会连数据卷删，慎用）
```

### 上线前注意
- `server/.env` 绝不提交进 git；DeepSeek 控制台设额度上限、阿里云费用中心设预算告警
- compose 的 `api.environment` 会覆盖 `DATA_DIR` / `DATABASE_URL` / `EMBEDDING_*` / `REDIS_URL`；`DEEPSEEK_API_KEY` / `DASHSCOPE_API_KEY` / `AMAP_MCP_KEY` 从 `server/.env` 注入
- 当前为演示配置：无鉴权、限流仅按 `deviceId`（可被改 deviceId 绕过）、CORS 全开——公网长期使用前需补齐；挂起轮次已持久化到 Redis（容器重启不丢）
- 国内服务器可直连 `https://api.deepseek.com`、`https://dashscope.aliyuncs.com`，无需代理

## 十、验证记录（摘要）

- **构建**：`server` 的 `npm run typecheck`、`npm run build`、`docker build` 均通过；`mobile` 的 `npx tsc --noEmit` 通过；`docker compose config -q` 通过
- **Agent 链路**：mock 模式下 `/api/chat` 挂起 → 客户端回传 → `/api/chat/resume` 继续，时序验证通过；真实 DeepSeek 下日历工具（写日程/提醒、查当天）与模型确认在 MuMu + 真机实际验证
- **系统日历**：日程写入 CalendarProvider、日程页读取与删除、权限弹窗、「明日 N 项」入口均已验证
- **联网搜索**：DeepSeek 官方 Search API 实际问答（「黎曼猜想」「深圳天气」）、来源折叠块展开/收起、联网开关开与关、开启即强制搜索均验证
- **高德地图 MCP**：路径规划（短/中/长途按距离推荐）、`amapuri://` 跳转高德对应出行方式页面（t=0/1/2/3/4/10 实测）、`maps_around_search`、`get_current_location`（真机 GPS；无 GMS 模拟器超时反问）均已验证
- **长期记忆**：云端 `qwen3.7-text-embedding-flash`（1024 维）抽取/跨会话语义召回/阈值校准（0.52）/`replaces` 冲突覆盖/`/api/memory` 查看删除清空、App 记忆面板删除与清空均已验证；切换模型自动清旧向量逻辑已实现
- **Redis**：结果缓存命中、分钟/每日限流 429、搜索配额耗尽退化为 `maps_weather`、Redis 不可达 fail-open 均已验证
- **语音输入**：MuMu 与 **Android 真机**均已验证按住说话 → `qwen3-asr-flash` 识别 → 自动发送；`/api/asr/transcribe` 的 multipart/base64/错误码已验证
- **会话持久化**：会话历史存 PostgreSQL（`sessions` / `session_messages`，`/health` 的 `sessions:postgres`），启动时自动把旧 `data/sessions/*.json` 导入（线上导入 3 个旧会话实测）；服务重启后上下文保持；客户端 force-stop 重开后从本地恢复；侧栏（默认收起/展开/搜索/选择删除/新对话/记忆入口）交互均验证；未配 `DATABASE_URL` 时回退本地 JSON 文件（`sessions:file`）实测
- **挂起轮次持久化**：`/api/chat` 返回 `tool_pending` 时 run 写入 Redis（`cat:run:v1:<runId>`，TTL 600s）；本地测试与线上实测「挂起 → 重启 api 容器（`docker restart cat-api-1`）→ `/api/chat/resume` 继续完成」成功，完成后 Redis key 自动删除；Redis 未配置时回退内存（`pendingRuns:memory`）实测
- **APK**：`expo prebuild` + `assembleRelease` 产出 44 MB 独立 APK（arm64-v8a + x86_64），在 MuMu 安装启动进入对话页、连上云端后端；修复了「只打 arm64 导致 MuMu SoLoader 找不到 `libreactnative.so` 闪退」的问题
- **阿里云部署**：2C1G + 2G swap，本地 build/save 镜像上传 `docker load` 后 `docker compose up -d --no-build`，`api` + `pgvector` + `redis` 全 healthy；域名 + Caddy HTTPS 后外网 `/health` 200 并打通聊天/记忆/搜索；旧方案 IP+HTTP 也验证过
- **未验证 / 已知不适用**：iOS（无 Mac，代码为通用写法未实测）；Tavily/博查/Serper 只按官方接口实现未用真实 Key 实测；`get_current_location` 在无 GMS 的模拟器取不到定位；长途火车/航班实时票价依赖 `web_search` 与模型知识，不保证查到

## 十一、已知限制

- 会话历史存 PostgreSQL 的 `sessions` / `session_messages` 表（每条消息带 `at` 时间戳，不限制消息数）；未配 `DATABASE_URL` 或连接失败时回退为 `DATA_DIR/sessions/<sessionId>.json`（单文件最多保留 500 条）；无论哪种后端，发给模型的上下文仍是最近 40 条（`MAX_HISTORY`，从 user 消息边界截断）
- 客户端会话列表仍是单设备本地（AsyncStorage `cat.chat.conversations.v2` / `cat.chat.activeId.v2`，旧单会话自动迁移）；`deviceId` 在 `cat.deviceId.v1`；会话已集中在服务端 PostgreSQL，但还没有账号体系，未做跨设备同步/拉取服务端会话（`GET /api/sessions` 客户端目前只用于删除）
- 挂起轮次存 Redis（`cat:run:v1:<runId>`，10 分钟 TTL，每次挂起刷新）+ 内存副本；Redis 不可用/未配置时只存内存（此时服务重启会丢等待手机执行的当轮）；多实例部署需共用同一 Redis；等待超过 10 分钟未回传的轮次会过期，需要用户重发
- 工具在手机端执行，**Web 端不可用日程/定位功能**（会提示）
- 无工具写操作确认、无鉴权、CORS 全开；限流按 `deviceId` 可被绕过
- 第三方日历 App 是否显示 Cat 日历里的日程取决于其同步机制
- 长期记忆：按 `deviceId` 隔离（重装/清数据即新用户）；只抽取稳定信息，未做全量会话摘要；embedding 走云端（记忆文本会发给阿里云百炼）；查询侧超时 8s，失败时只注入 profile 跳过语义召回；向量列 `halfvec`（HNSW 对 `vector` 最多 2000 维）
- 外部结果缓存为演示级：搜索缓存不区分搜索提供方，时效性数据最多滞后一个 TTL（搜索 10 分钟、天气 30 分钟、路线 5 分钟）
- 语音为「松开后识别」（非实时上屏）；分享入口、小组件未实现
- 高德地图 MCP 依赖 `AMAP_MCP_KEY` 与免费配额，上游不可用时该轮自动退回不带地图工具的对话

## 十二、后续可加

1. 写操作确认卡片 + 审计日志
2. 工具调用 trace 持久化 + Debug 页面（token / 延迟 / 成本）
3. 语音播报（系统 TTS）/ 实时语音识别（qwen3-asr-flash-realtime）
4. 主动提醒 / 每日简报（本地通知）
5. 20–30 条评测脚本（路由、工具选择、时间解析）
