# GPTGrok2API Go

这是一个自托管的 OpenAI 兼容网关。本仓库基于 [lichao199208/gptGrok2api](https://github.com/lichao199208/gptGrok2api) 持续开发，当前版本为 `1.3.4-go`，代码以 `main` 分支为准。

项目通过网页协议和授权协议接入 ChatGPT、Codex 与 Grok，不是 OpenAI、ChatGPT 或 xAI 官方服务。上游接口、模型、账号策略和可用性会变化，请只使用你有权使用的账号，并自行承担账号、网络和内容风险。

## 功能

项目自管的定时备份入口和恢复边界见 [CFM 核心备份](deploy/backup/README.md)。备份范围随
数据结构更新，1Panel 仅负责定时调用；Google Drive 凭据及恢复密码不进入源码仓库。

- OpenAI 兼容接口：Chat Completions、Responses、Anthropic Messages、搜索、文件、图片、视频和可编辑文件任务。
- ChatGPT Web：多模态对话、动态模型目录、能力额度、模型路由、浏览器环境和 Cookie 隔离、出口时区。
- 图片处理：`gpt-image-2` 生成/编辑、多参考图、mask、`background`、`output_format`、异步任务、结果筛选和有限重试；逻辑模型可按路由在 ChatGPT 与 Adobe 之间选择，Adobe 仅接收已验证的兼容参数。
- Image 2.5：`gpt-image-2.5-sunburst` / `gpt-image-2.5-flare` 接入同步和异步图片接口，按完整型号直通 Web；静态出图与 GIF 能力独立判断。旧 `gpt-image-2` 保留会话模型映射。说明与验证边界见 [GPT Web 图片模型](docs/image-web-models.md)。
- Image 2.6：`gpt-image-2.6-sunburst` / `gpt-image-2.6-flare` 走独立 Web 模型路由；生成接口可使用 `output_format=gif`，保留完整动画并核对帧数和时长。使用说明与边界见 [Image 2.6 / GIF](docs/image26-web-protocol.md)。
- 账号池：JWT、OAuth refresh token、Grok SSO/OAuth、分组、额度预占、失败换号、限流冷却和并发控制。
- 账号维护：Session JSON 导入、重新登录进度、401 自动恢复、2FA 开启/续跑/TOTP 查看、账号清理。
- Grok 凭据失效：账号验证、额度刷新确认凭据无效时同步标记账号归档与运行池，文字、图片、视频统一跳过；普通刷新和同步入池不会解除异常或手动禁用，需显式验证成功后恢复。
- Grok 账号页的「重新登录」使用已保存的邮箱和密码进入共享浏览器队列。「重新登录进度」默认收起，展开可查看每次尝试的阶段和结果。遇到年龄确认时，本次任务结束，请用该账号在 Grok 官网完成确认后再重试。登录成功后替换账号与调用池的 SSO，释放浏览器后自动刷新文字、图片和视频额度。
- Grok 注册后校验：使用独立连接查询Fast额度，保留绑定代理与凭据，不复用其他请求的长期连接，也不自动重试403。失败在任务和账号管理中保留脱敏的上游状态/网络错误类别，账号维持待验证；复用已保存结果校验成功后启用账号，并在实际入池后标记“已加入”。
- Grok 参考图上传（2026-11-03 核实）：默认采用官方 Imagine v2 的申请地址、原文件上传、确认及状态查询流程，保留原图字节与账号日常出口；原官方 `upload-file` 配置自动迁移到 `upload-file-v2`，自定义兼容端点仍保留。上传失败即停止，遇到 Cloudflare 挑战明确显示验证原因，不自动重传、换号或退回纯文字生成；上传地址和账号凭据不写入日志。
- Grok 参考生图/图片编辑最多 5 张参考图，参考生视频最多 7 张。对话画图页面按模式和模型显示数量上限，同步、异步生图及视频接口均拒绝超限；整批添加超限时明确提示，不截取部分图片。切换模式后保留已选参考图，超限时需移除多余图片才能发送。
- 对话画图中的视频模式固定使用 `grok-imagine-video`，默认 6 秒、720p、竖屏，可设置比例、分辨率和风格，支持参考图；添加参考图保持视频模式。参考图最多 7 张、每张不超过 16 MiB；输入必须为可识别的图片，所有图片上传成功后才开始生成，上传与生成使用同一个账号。当前 Web/SSO 视频接口不接受外部参考视频。
- Codex：OAuth 多阶段授权、邮箱/2FA/手机号/SMS 验证、已有 2FA 复用、CPA 凭据导入、绑定和同步。
- 注册中心：ChatGPT Free 原生注册、iCloud 邮箱上游、验证码、注册失败补偿、定时批次和注册后自动开启 2FA。
- Grok 媒体额度与调度：生图统一使用 `grok-imagine-image-pro`，图片编辑保留 `grok-imagine-image-edit`，二者统一使用 `imagePro` 图片额度；视频默认720p，可显式选择480p，两档共用 `video720p` 额度。模型列表不再提供普通/Lite生图，旧模型名兼容升级到Pro，显式480p请求保留所选分辨率。媒体查询失败不影响文字凭据状态，零余额、次数未明确、缺失和失败分开显示。
- Grok 媒体额度查询使用独立连接，保留账号绑定代理、Cookie和原请求参数；不借用其他请求的长期连接。每次只发一个只读查询，不自动跟随重定向或在403后立即重试；记录请求/路由摘要与HTTP响应类型，不记录凭据或响应正文。
- Grok 自动轮询：现有开关统一控制 SSO 登录态检查、媒体后台额度刷新及 OAuth 凭据/账单查询；关闭后生成前的必要额度校验仍保留。登录态默认每小时复检，包含自动标记异常的账号，跳过手动禁用；SSO 使用只读 Fast 额度查询，尚未交给 CPA 的 OAuth 使用 billing 查询，已交付凭据由 CPA 续期、CFM 不再独立刷新；不通过生成请求探测，账单成功不代表各模型可用。完成时间和下次执行时间持久化，避免每30秒重复整轮检查。
- Grok 媒体后台刷新：启动后60秒开始，每15秒扫描，每轮最多4个实际查询；近期使用账号约每5分钟、空闲/耗尽账号约每小时检查，上游恢复时间到达后补查。每账号自动尝试至少间隔30秒；401/403/429至少退避15分钟，其余失败至少1分钟，连续失败延长至30分钟，更长的 Retry-After 优先。生成前只使用5分钟内成功且足够的额度；池中已有满足请求的账号时不额外轮询空闲账号。手动刷新也遵守正在生成、结算等待与维护保护。
- Grok 检测结果：账号页展示登录检测、图片/视频各自的调度状态、下次检查时间及最近20条实际额度变化。失败保留上次成功额度供历史查看，不能参与调度；未知额度不清除该能力的预占，预计恢复时间不会自动增加余额。
- Grok 共享额度保护：图片按请求张数预占，视频按每段不超过6秒为1单位保守预占；这不是上游固定计价承诺。同一账号媒体请求串行，生图与编辑共用预占记录。请求发出前持久化预占及5分钟异常重启保护，正常结束后等待30秒结算再查询校准；手动刷新也不跨过进行中的请求或结算等待。上游缺失次数时不猜测无限额度，不足时不自动降级。视频流内限流/凭据/审核/中断按类型反馈，结果未知不自动重发。
- Grok 和代理：Grok Web/Console/Thinking/Imagine、视频、代理池/代理组/订阅、节点健康和可选 clearance 服务。
- xAI OAuth：授权后先检测 grok-4.7，通过后交付 CPA 并由 CPA 负责续期。支持定时降智风险检测、账号标记和对应 CPA 凭据移除；无法自动移除时显示人工处理信息。历史交付仍通过只读核对确认。说明见 [xAI OAuth 与 CPA](docs/oauth/xai-cpa.md) 和 [降智风险检测](docs/oauth/xai-quality.md)。
- 管理控制台：账号、注册、代理、图片图库、调用日志、参考图预览、实时监控、提示词、备份和系统设置。

删除账号时可以开启 iCloud 邮箱同步清理。系统先删除项目账号，再按保存的邮箱账号 ID 和邮箱地址查询上游别名并删除；清理失败会逐条报告，不会恢复已经删除的项目账号。

邮箱管理的操作日志显示完整邮箱地址，并单独标注资产 ID；历史日志会关联保留的邮箱资产，已同步删除上游的邮箱仍可追溯。

邮箱来源的注册能力由当前 HME 适配器和已保存配置计算；历史来源升级后可直接用于 Adobe 注册，无需重建来源或重新保存密码。停用与配置不完整的来源仍不可选择。

GPT、Grok 和 Adobe 共用一层邮箱资产协调器。删除已注册账号后，对应平台永久标记为“已使用，待清理”，释放占用但禁止该平台再次注册（包括自动分配、补偿重试及手动启用）；其他平台独立保留。邮箱管理支持按此状态筛选，并沿用现有 HME 同步删除：其他平台仍有占用时不得删除上游邮箱。升级时仅依据明确的历史账号占用释放事件补记，普通注册失败释放不受影响。邮箱管理可分别禁用 GPT、Grok 或 Adobe 注册，也可全部禁用；旧版全局禁用状态兼容为所有平台禁用。分配和补偿重试按目标渠道检查，仍按创建时间优先复用，没有可用资产时才向上游创建邮箱。渠道禁用不影响已有账号和收信，也不会触发上游删除。邮箱资产、平台占用、注册任务和清理结果保存在 PostgreSQL；同一个邮箱可以同时有 GPT、Grok 和 Adobe 占用，只有所有占用及注册预留释放后才允许删除上游别名。协调器保留邮箱来源 ID，注册失败补偿会复用原邮箱，账号删除会写入邮箱事件日志。`POST /api/icloud/reconcile` 可把已有 iCloud 邮箱和历史账号重新纳入登记，`GET /api/icloud/mailboxes` 与 `GET /api/icloud/events` 用于查看资产和操作历史。

xAI OAuth 账号列表的“后台授权”会将所选账号加入异步任务：服务端使用该账号已有 SSO，在隔离的 Grok Browser 会话中完成设备码和授权确认，再由 Go 后台取回 Token。保存前核对返回邮箱；缺失或不匹配时拒绝保存。同一账号的在途任务会复用，刷新页面可以恢复状态；服务中断、确认结果不明时不自动重放授权。SSO 无效、要求 MFA/人工验证或无法识别确认页时显示具体原因，手动设备码保留为备用入口。此流程使用账号的日常出口，未单独设置时跟随全局默认，不读取注册渠道代理；Worker 沿用 `grok.api_base/api_key`。授权开始时固定 CPA 目标，成功后自动交付，交付失败保留凭据并允许单独处理。CFM 保留加密副本，CPA 负责交付后的续期。任务和日志不保存 SSO、设备码或 Token。授权和交付成功不等于模型可用或额度充足。

注册页的任务参数按 OpenAI、Grok 分别自动保存：任务模式、注册总数、线程数、目标额度/可用账号数、检查间隔、代理选择和 Resin 配置均独立。切换渠道恢复各自设置，刷新或重启后仍保留；旧版共用参数首次读取时复制为两套，之后互不覆盖。注册运行时可切换渠道，两边可同时运行；启停、清理历史、统计、日志、邮箱来源选择和定时批次分别属于各自渠道。切换只改变当前视图，不修改后台默认渠道，也不会停止另一边任务。请求必须通过 `?target=openai` 或 `?target=grok` 指定渠道，保存只更新本渠道；省略参数保留旧客户端默认渠道语义。自动与手动补偿读取原任务所属渠道的配置。来源连接和凭据仍由共享邮箱资产模块管理。旧 `openai_registration_schedule.json` 首次升级时固定为升级前默认渠道的定时器并保留触发时间，另一个渠道使用 `registration_extra_schedule.json`；文件中的 `target` 持久保存归属，后续切换不改绑。注册引擎目前仅支持按数量模式，独立保存不会新增额度/可用账号模式的执行能力。

Grok 注册的「定时启动」与 OpenAI 独立，只保存开关和间隔；触发时读取本渠道最新保存的参数，已有任务或维护时跳过本次。失败自动补偿不依赖定时开关：已保留邮箱与浏览器环境且遇到超时、网络读取错误、HTTP 408/429/5xx 时，最多自动重试 3 次，依次等待 5 分钟、30 分钟、2 小时，并尊重更长的 Retry-After 和出口冷却。每次创建子任务，复用原邮箱占用和浏览器环境，按当前渠道配置分配本次代理；历史、预算和运行前的占用记录持久保存，手动重试和重启不清零。明确注册拒绝、邮箱无效/已注册、人工验证或主动停止不自动重试；进入最终注册提交后结果不明的超时/断流需要人工核对，不重复建号；已取得 SSO 后的入库/校验失败只恢复保存结果，不重新注册。旧版强制标记为手动的临时失败会重新检查，并等待完整冷却期；不会立即重放。

Grok 失败后释放邮箱预留，但新批次会跳过本渠道已有注册记录的邮箱，使用其他合格邮箱或创建新邮箱；未占用不等于可以绕过旧任务的冷却和处理决定。同一邮箱跨任务链共用最多 3 次自动补偿预算，按每条根任务的累计次数汇总，不重复累计父子记录。历史重复等待计划会在加载或调度前收敛为一条，保留最晚冷却；已有账号、需人工处理或总次数耗尽时不再自动补偿。手动重试保留预算并尊重同邮箱限流冷却，合并记录不可单独启动。失败释放、另一渠道状态和邮箱状态枚举不变；不删除历史、不自动重放注册。

Adobe 可重试的注册失败同样保留原邮箱、历史链及最多 3 次自动补偿预算：确定未提交或明确被拒绝时，用新任务和独立浏览器目录重新注册；创建结果已受理但注册流程未完成时也停止后续验证，不恢复原注册会话，由管理员手动重新注册并创建新任务和独立浏览器目录；只有已保存完整账号结果时才补入库/校验。已经明确进入媒体会话后置准备的任务仍只恢复媒体会话，不重新创建账号。创建结果未知时不默认转入登录，也不自动重新创建；最新失败任务可提供“手动重新注册”，由管理员明确发起新尝试，保留原结果、邮箱归属、冷却和预算。HME 接码兼容已观测的 iCloud 转发后缀和 Adobe 明确验证码标签，邮件等待超时独立提示。具体证据与兼容边界见 [Adobe 注册](docs/adobe/README.md#账号额度与注册)。

代理池是可选项。注册任务使用注册页选择的出口，单次流程保持绑定，补偿子任务按当前注册配置重新分配；注册成功不会把该出口复制为日常调用的代理。GPT、Grok 和 Adobe 账号日常请求统一使用手动设置的账号出口，没有单独设置则跟随「代理管理」中的默认出口，覆盖聊天、额度查询、参考图上传、图片/视频生成、轮询及结果下载。「代理管理 → 账号日常出口」支持跟随默认出口、明确直连、单个代理和固定节点，手动调整保留原因和历史。固定节点被禁用、删除或 URL 改变时继续报不可用，不自动更换。历史注册自动绑定及旧 Grok 自动直连规则按来源兼容为继承默认，保留原始账号字段和注册任务证据，不进行启动时批量改写；真正的手动设置继续优先。规则、兼容范围与回退边界见 [账号日常出口](docs/account-egress.md)。

Resin 接入：在注册页「注册代理」选择独立的「Resin 代理」，填写网关地址（如 `http://resin:2260`）、Platform 和代理 Token，无需新建代理组，也无需填写 Account。Account 按任务生成并在请求前保存，同一次注册尝试沿用绑定；成功账号的日常请求独立跟随默认出口或手动账号设置；补偿子任务生成新的 Account，仍保留原邮箱和重试链，不能保证分到不同节点；普通自定义代理不会自动附加 Account。Resin 自行管理内部节点，一个任务的上游拒绝只暂停该任务，不冻结整个渠道。旧版代理组里的 Resin 配置仍兼容已有绑定。任务身份稳定不代表物理 IP 永远不变，租约和故障切换仍由 Resin 管理。

每个节点的「注册任务并发」默认 1，GPT/Grok 共用容量；图片并发仍独立配置。注册分配采用轮询，不使用图片组的随机或时间窗口策略。注册限流/明确拒绝只对对应平台的注册用途暂停 15 分钟，不影响其他平台或已有账号调用。代理绑定按当前配置的节点 URL 校验，不能保证动态代理背后的公网 IP 不变；并发和暂停状态用于单主应用实例。

## 参考资料

- [CHANGELOG.md](./CHANGELOG.md)：版本和功能变更。
- [DEVELOPMENT.md](./DEVELOPMENT.md)：开发、构建和调试。
- [多模态聊天](./docs/multimodal-chat.md)：ChatGPT Web 图片输入、Responses 和流式边界。
- [图片 mask](./docs/image-mask.md)：图片编辑 mask 语义和限制。
- [ChatGPT Free 注册](./docs/registration/go-free.md)：iCloud 邮箱、浏览器环境、验证码和注册恢复。
- 基础项目：[lichao199208/gptGrok2api](https://github.com/lichao199208/gptGrok2api)，本仓库在其基础上持续开发。
- 协议和实现参考：[yukkcat/chatgpt2api](https://github.com/yukkcat/chatgpt2api)。
- 注册协议参考：[turb-gpt-free-register](https://github.com/myfanhua/turb-gpt-free-register) 的 protocol 流程、浏览器画像和 Sentinel 调用顺序。
- 图片参数参考：[OpenAI 图片编辑接口](https://developers.openai.com/api/reference/go/resources/images/methods/edit)。

ChatGPT、Codex 和 Grok 的登录与业务请求使用上游网页或授权协议。公开 API 文档只用于参数兼容参考，不能保证网页协议长期有效。

## 架构

GPT 和 Grok 是两条平行的能力链路，共用任务、日志、代理、媒体存储和管理界面，但不共用运行时账号池：

| 能力 | GPT 链路 | Grok Web 链路 |
| --- | --- | --- |
| 文本 | ChatGPT Web 多模态、动态模型和工具调用 | Grok Web Chat、Reasoning/Thinking、Console Responses |
| 媒体 | `gpt-image-2` 生成、编辑、mask 和异步任务 | Imagine 图片 Lite/普通/Pro、图片编辑、Imagine Video |
| 账号凭据 | `data/accounts.json`，由 GPT `accountPool` 调度 | `data/grok_accounts.json` 保存注册归档，`data/grok_runtime_accounts.json` 由 Grok `grokAccountPool` 调度 |
| 状态与额度 | GPT 账号校验、模型发现和额度刷新 | Grok SSO 探测、`rate-limits` 额度、运行时同步和独立失败冷却 |

模型路由先确定 provider，再选择对应账号池和协议客户端。这样 Grok SSO 不会被 GPT 的 JWT 校验、401 清理或模型发现误处理；GPT 账号也不会被 Grok 的媒体或 Console 请求选中。注册成功后，Grok SSO 只进入 Grok 运行时文件，账号管理页面仍通过独立的 Grok 标签页查看和操作。管理员的 Grok 列表和卡片完整展示邮箱与账号 ID，长内容换行显示；密码、SSO、Cookie 等凭据仍不在账号列表接口返回。

```mermaid
flowchart LR
  client["兼容 API 客户端"] --> api["/v1 API"]
  admin["管理员和 Web 控制台"] --> management["管理 API"]
  api --> core["Go 网关和账号调度"]
  management --> core
  core --> chatgpt["ChatGPT Web"]
  core --> grok["Grok Web 和 xAI"]
  core --> codex["Codex OAuth"]
  core --> mailbox["邮箱资产协调器"]
  mailbox --> email["iCloud 邮箱上游"]
  mailbox --> postgres["PostgreSQL"]
  core --> external["CPA 或 Sub2API"]
  core --> proxy["代理出口和健康检测"]
  core --> storage["本地账号、任务和媒体"]
  core --> queue["JSON 或 Redis 队列"]
```

## 快速启动

要求 Docker Engine 24+、Docker Compose v2 和可访问上游服务的网络出口。

```bash
git clone https://github.com/SkyKoo/gptGrok2api.git
cd gptGrok2api
cp .env.example .env
mkdir -p data logs
test -f config.json || printf '{}\n' > config.json
test -f data/auth_keys.json || printf '{"items":[]}\n' > data/auth_keys.json
```

编辑 `.env`，至少设置两个不同的随机密钥：

```dotenv
CHATGPT2API_AUTH_KEY=replace-with-a-long-random-api-key
CHATGPT2API_ADMIN_KEY=replace-with-a-different-admin-key
CHATGPT2API_PORT=3000
GO_PUBLIC_BASE_URL=https://your-domain.example
CFM_POSTGRES_PASSWORD=replace-with-a-long-random-password
```

启动默认 Go 服务、Redis 和 PostgreSQL：

```bash
docker compose up -d --build
docker compose ps
curl -fsS http://127.0.0.1:3000/health
```

控制台地址为 `http://服务器地址:3000/`。默认 Compose 不启动本地 iCloud 邮箱服务；使用仓库内服务时执行：

```bash
docker compose --profile local-icloud up -d --build
```

服务端的邮箱会话保存在 `data/icloud-privacy-mail/`。`ICLOUD_PRIVACY_MAIL_API_KEY` 只供后端访问，不要把邮箱管理接口暴露到公网。

需要独立图片队列时使用 `docker-compose.go.yml`。该文件的图片网关只监听 `127.0.0.1:3001`，并要求外部网络：

```bash
docker network inspect gptgrok2api_default >/dev/null 2>&1 || docker network create gptgrok2api_default
docker compose -f docker-compose.go.yml up -d --build
curl -fsS http://127.0.0.1:3000/health
```

服务器反向代理可以叠加 `deploy/docker-compose.server.yml`，它把服务绑定到 `127.0.0.1:8000`。该覆盖文件要求外部网络 `deploy_sub2api-network`；反向代理需要转发 `/`、`/v1`、`/api`、`/images`、`/files` 和 `/v1/files`，并支持 SSE、multipart 和长请求。

## 对话画图与 OAuth 的使用范围

2026-11-02 确认：对话画图暂时只接入 Web 端能力。GPT 对话和图片使用 ChatGPT Web，Grok 对话、图片和视频使用 Grok Web / SSO；模型列表按各自 Web 目录与账号权限展示。对话画图当前未接入 Codex OAuth 推理通道，也暂不新增 xAI OAuth 推理通道。

CFM 保留 Codex OAuth 和 xAI OAuth 的授权、凭据管理及 CPA 同步能力；两类 OAuth 的后续模型使用与调用验证统一通过 CPA 进行。`grok-4.5` 等 OAuth 模型是否可用，在 CPA 中验证，不据此加入 Web 模型列表。CPA 接收凭据与实际模型调用成功分别验收。

## Grok Web 对话模型目录

Grok 网页端通过 `POST /rest/modes` 提供模式、中文名称、描述和账号权限。CFM 使用稳定的 `grok-web-auto`、`grok-web-fast`、`grok-web-expert`、`grok-web-heavy` ID；请求向上游发送对应的 `modeId`，页面和 `/v1/models` 的 `name` 显示官方描述，不把模式固定标成某个版本。2026-11-02 读取的公开目录中，Expert / Heavy 描述为 Grok 4.7；这只是当时的官方描述，不等于每个账号都具备使用权限，也不能证明 Web 可指定 `grok-4.5`。OAuth / CLI 的模型验证属于另一条通道。

服务使用各账号现有 Cookie 和调用出口读取目录，不生成内容。目录缓存6小时；后台沿用启动2分钟后、每15秒扫描的节奏，每轮最多刷新2个账号。首次读取模型列表可补查1个账号；请求所需模式没有已确认可用账号时，最多补查2个到期账号。单次目录请求超时12秒，不跟随重定向、不自动重试；失败退避15分钟。缓存过期时不再显示其版本说明，也不凭旧权限发起调用。可用 `GO_GROK_MODES_URL` 指定测试目录接口。

账号只有在官方 `availability.available` 明确存在、目录仍新鲜且未被禁用或判为凭据异常时才可调度；`requiresUpgrade`、`unavailable`、`comingSoon` 和未知权限均排除。已知耗尽且未到重置时间的对应模式额度也会排除，Fast 余额不能代替 Expert 余额；目录权限查询不返回精确余量，文字额度仍以既有额度查询及实际请求反馈为准。目录401同步标记凭据异常；403、429及网络错误不会被误判为凭据失效。目录接口成功不代表已经完成真实模型生成测试。

旧 `grok-4.20-*` 及 `grok-4.3-fast` 名称保留为 Web 模式兼容别名，但不再出现在聊天模型列表中；响应返回规范的 `grok-web-*` ID，不承诺固定旧版本。页面保存的旧选择会迁移到对应模式。缺少当前官方目录依据的 `grok-4.3-beta` 不再提供。Console 模型和 xAI OAuth 测试保持各自通道。

## xAI OAuth 额度与 CPA 同步

在“OAuth 授权 → xAI OAuth”中先选择 CPA 目标，再在账号行完成授权。后台授权、手动设备码或凭据导入成功后自动交付 CPA；同一行展示授权进度和交付结果。已交付的授权链由 CPA 续期，CFM 保留加密副本但不再用它刷新 Token、读取账单或测试模型。仅刷新列表不会向上游查询余额。尚未交付的独立凭据可在行内“更多 → 额度与测试”中查询 `/billing`；此路径使用账号日常出口。

2026-11-02 实测的 billing 数据位于 `config.monthlyLimit.val`、`config.used.val`、`config.onDemandCap.val`，账期来自 `billingPeriodStart` / `billingPeriodEnd`；同时兼容旧版 `creditUsagePercent`。同日对指定账号进行真实验证：`/billing` 月度/按量上限均为 0，修正 CLI 请求头后 `grok-4.5 /responses` 仍返回 200/completed。因此显示“月度额度 0 · 可用总量未知”，不从 billing 零值推断无调用权限，也不显示虚假的 100%。账期结束不承诺届时增加额度。缺字段显示“上游未提供”，HTTP/解析错误显示“查询失败”及具体原因。授权状态、OAuth 余额、凭据到期时间分别展示；OAuth 余额不代表 SSO 图片或视频余额。

CPA 使用“账号导入”中已有的连接配置。服务端按 CPA xAI 格式上传 `xai-<邮箱>.json`（`type=xai`、`auth_kind=oauth`），文件包含 OAuth 凭据和到期时间，不包含 SSO。授权开始时固定目标，上传前核对同名文件的渠道和邮箱，上传后精确回读确认本次凭据；只有确认成功才显示“已交付 CPA”。交付失败与授权失败分别记录，可在账号行处理；上传结果未知时先核对，不重复上传。

历史交付通过“核对 CPA”确认账号关联，不用 CFM 旧副本覆盖 CPA 已续期的凭据，也不因本地副本到期提示重授权。切换页面目标只影响后续新授权。新凭据通过 grok-4.7 检测后才上传；历史交付记录不代表检测已通过。定时检测默认每 24 小时运行，可设置或关闭。完整语义见 [xAI OAuth 与 CPA](docs/oauth/xai-cpa.md)。

## API 用法

普通 API 使用 `CHATGPT2API_AUTH_KEY`，管理接口和控制台使用 `CHATGPT2API_ADMIN_KEY`。认证方式：

```http
Authorization: Bearer <api-key>
```

常用接口：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/health` | 健康检查 |
| `GET` | `/v1/models` | 动态模型目录 |
| `POST` | `/v1/chat/completions` | 文本、多模态和工具调用 |
| `POST` | `/v1/responses` | Responses 兼容接口 |
| `POST` | `/v1/messages` | Anthropic Messages 兼容接口 |
| `GET` | `/v1/videos?client_task_id=<原幂等键>` | 提交响应丢失时，只读查找同一调用身份的原视频任务 |
| `POST` | `/v1/images/generations` | 图片生成 |
| `POST` | `/v1/images/edits` | 图片编辑和 mask |
| `POST` | `/api/image-tasks/generations` | 异步图片生成 |
| `GET` | `/api/image-tasks/{id}` | 查询异步任务 |
| `POST` | `/v1/videos` | 创建视频任务 |
| `GET` | `/v1/videos/{id}` | 查询视频任务 |
| `GET` / `HEAD` | `/v1/videos/{id}/content` | 下载已完成的视频，支持 Range；开启内容核对时仅交付通过的结果 |
| `POST` | `/v1/editable-file-tasks` | 创建 PPT/PSD 等可编辑文件任务 |

文本聊天：

```bash
curl http://127.0.0.1:3000/v1/chat/completions \
  -H 'Authorization: Bearer your-api-key' \
  -H 'Content-Type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"介绍一下这个项目"}]}'
```

图片编辑使用 multipart，可提交多个 `image` 字段：

```bash
curl http://127.0.0.1:3000/v1/images/edits \
  -H 'Authorization: Bearer your-api-key' \
  -F 'model=gpt-image-2' \
  -F 'prompt=保留主体，把背景改成蓝色' \
  -F 'image=@reference.png;type=image/png'
```

`gpt-image-2` 支持 `size`、`background` 和 `output_format`。同步接口返回 Base64；异步接口返回任务 ID，结果使用本站文件 URL。长任务建议使用异步接口，并确保反向代理等待时间足够。未列出的官方参数不代表已实现。

Grok Pro 生图通过 SSO WebSocket 的 `resolution_name` 请求 `1k` / `2k` 档位，并按 `n` 传递 `num_generations`；`size` 同时映射比例和分辨率档位（例如 `2048x2048`、`2560x1440` 请求 2K），不保证精确输出像素。2026-11-02 实测当前账号的 2K 请求被上游以 Invalid argument 拒绝，尚未确认是账号权限还是接口参数限制；对话画图暂仅提供自动/1K，API 显式 2K 请求被拒绝时返回明确中文错误，不自动降级或重发。CFM 等待每张图片的 `completed` 终态后优先下载最终资源，验证真实图片内容并原样保存；不再按文件大小或 JPEG 扩展名把预览当作完成图。支持实际使用的 `imagine-public.x.ai` 公共原图域名，下载不携带 SSO/Cookie，也不跟随重定向；其他原图仍限于已知 Grok 域名。原图下载失败不会回退到预览。Grok 编辑仍使用原编辑协议，本次不增加编辑的 2K 选项。

Grok Imagine 视频使用 `POST /v1/videos`（`multipart/form-data`）。对话画图的视频设置和外部调用均可显式设置以下参数；省略时才使用默认值：

| 参数 | 当前 CFM Web/SSO 支持值 | 默认 |
| --- | --- | --- |
| `model` | `grok-imagine-video` | 同左 |
| `prompt` | 必填提示词 | 无 |
| `seconds` | 当前免费 Web 通道接受 `1`～`6` 秒；显式 10/15 秒请求仍报错，不自动续接 | `6` |
| `resolution_name` | `480p`、`720p`；也接受 `resolution` 别名 | `720p` |
| `aspect_ratio` | `9:16`、`16:9`、`1:1`、`2:3`、`3:2` | `9:16` |
| `size` | 与上述比例对应的 `720x1280`、`1280x720`、`1024x1024`、`1024x1792`、`1792x1024` | 按比例确定 |
| `preset` | `custom`（自定义）、`normal`（普通）、`fun`（趣味）、`spicy`（大胆）；属于风格，不是质量等级 | `custom` |
| `input_reference` / `input_reference[]` | 图片附件，最多 7 张，每张不超过 16 MiB | 无 |

`size` 只选择比例，不是精确输出像素；与 `aspect_ratio` 同时提供时必须一致。`resolution` 与 `resolution_name` 同时提供时也必须一致。CFM 不再把显式 480p 请求改成 720p，不自行转码；最终像素尺寸由上游账号能力和实际结果决定。任务创建及查询响应增加 `resolution_name`、`aspect_ratio`、`preset`，记录采用的请求设置，不声称它们是文件测量值。旧响应字段 `quality: standard` 仅为兼容；当前协议没有独立质量参数，调用方可省略 `quality` 或传 `standard`，其他值会报错。

```bash
curl http://127.0.0.1:3000/v1/videos \
  -H 'Authorization: Bearer your-api-key' \
  -F 'model=grok-imagine-video' \
  -F 'prompt=纸飞机缓慢飞过蓝色天空' \
  -F 'seconds=6' \
  -F 'aspect_ratio=16:9' \
  -F 'resolution=480p' \
  -F 'preset=normal'
```

480p/720p 继续按已实测的 `video720p` 共享余额调度；不会为低分辨率复制一份额度。已知余额为零、快照失效及账号不可用时仍会阻止请求。Pro 生图、图片编辑和视频限流继续按对应媒体能力反馈。

2026-11-03 核对：当前官方网页的免费档时长门槛为 6 秒；查询的两个 basic 账号未返回 `maxVideoDurationSeconds`，不能据此推断拥有更长时长权益。CFM 原有 10+5 秒续接实现和模拟测试不代表免费账号支持 15 秒；当前公共接口允许请求 1～6 秒，保留的续接代码不作为已开放能力。官方网页脚本有受功能开关/账号能力限制的 1080p、灵活时长、音频和首尾帧相关字段；官方 xAI 视频 API 也有额外能力。它们不能等同于 CFM 当前 Web/SSO 路线已验证支持。当前接口尚未接入 1080p/4K、音频开关、联网搜索、外部参考视频编辑、专用首尾帧/关键帧、Auto/4:3/3:4/21:9 比例；不提供这些无效控件。未支持的参数、冲突参数及不合法时长在创建任务前返回 400，不会静默忽略或降级。

常用管理入口：

- `/api/accounts`：账号导入、编辑、分组、删除、重新登录和 2FA。
- `/api/accounts/quotas/refresh`、`/api/accounts/models/refresh`：刷新账号额度和模型目录。
- `/api/accounts/codex/oauth/*`、`/api/accounts/codex/sync`：Codex 授权和 CPA 同步。
- `/api/register`、`/api/register/schedule`：注册、补偿和定时批次。
- `/api/logs`、`/api/images`、`/api/proxy/*`、`/api/backups`：日志、媒体、代理和备份。

## 账号和注册注意点

- GPT 额度按到期时间和最近使用情况自动核对，忙碌账号暂缓、失败持久化退避；控制台可查看检查计划及最近 20 次额度变化。详见[额度检查与恢复](docs/gpt-quota-checks.md)。

- Session JSON 导入只读取浏览器会话中的 Access Token、邮箱、用户 ID 和到期信息；不会自动得到原始 2FA 密钥或 Codex 凭据。
- 重新登录和 2FA 会复用账号保存的浏览器环境、设备标识、代理和邮箱配置；失败会保留原凭据，不会自动创建新账号或重新绑定验证器。
- Codex OAuth 会按上游实际要求执行邮箱、2FA、手机号和短信步骤；已保存的 2FA 密钥只在上游要求时使用。
- CPA 导入先预览再绑定，默认不覆盖已有凭据；邮箱或账户 ID 冲突时必须人工选择。
- 注册默认关闭定时启动和注册后自动 2FA。失败后保留原邮箱；GPT 只对临时错误自动补偿，Grok 当前需手动重试。每次补偿创建独立子任务，保留原记录并沿链累计自动补偿次数，已有冷却不因新任务而提前结束。上游明确拒绝或安全验证未完成时，先核查原因，不自动重试。
- GPT 和 Grok 注册必须先经过 PostgreSQL 邮箱资产协调器；数据库不可用时会停止注册，避免绕过资产登记直接创建上游别名。
- iCloud 邮箱上游只由后端访问。删除项目账号后的邮箱清理失败不会回滚项目账号删除，必须根据管理日志单独处理残留邮箱。
- 上游账号、模型、额度和邮箱协议会变化；健康检查通过只表示网关和依赖存活，不表示上游账号可用。

## 主要配置

| 变量 | 说明 |
| --- | --- |
| `CHATGPT2API_AUTH_KEY` | 普通 API 密钥。 |
| `CHATGPT2API_ADMIN_KEY` | 管理 API 和控制台密钥。 |
| `CHATGPT2API_WEBUI_KEY` | 可选的独立 Web UI 密钥。 |
| `CHATGPT2API_PORT` | 主 Compose 宿主机端口，默认 `3000`。 |
| `GO_PUBLIC_BASE_URL` | 图片、视频和文件的公开 HTTPS 前缀。 |
| `GO_CONFIG_PATH` | 运行时 JSON 配置，容器默认 `/app/data/config.json`。 |
| `GO_GROK_RUNTIME_ACCOUNTS_PATH` | Grok 运行时账号池文件，默认 `data/grok_runtime_accounts.json`；与 GPT `accounts.json` 分离。 |
| `GO_QUEUE_BACKEND` / `GO_REDIS_ADDR` | 队列类型和 Redis 地址；可选 `json` 或 `redis`。 |
| `GO_DATABASE_URL` | 邮箱资产协调器的 PostgreSQL 连接串；GPT/Grok 注册必须配置，未配置时仅可运行不依赖邮箱资产的兼容功能。 |
| `CFM_POSTGRES_DB` / `CFM_POSTGRES_USER` / `CFM_POSTGRES_PASSWORD` | Compose 内置 PostgreSQL 的数据库、用户和密码；生产环境请替换默认值。 |
| `GO_REQUEST_TIMEOUT_SECONDS` | 上游单请求超时，运行时限制 10–300 秒。 |
| `GO_CHAT_MAX_RETRIES` / `GO_CHAT_RETRY_CODES` | 聊天和图片常规换号重试配置。 |
| `GO_IMAGE_ACCOUNT_CONCURRENCY` / `GO_IMAGE_MAX_CONCURRENCY` | 图片单账号和单进程并发。 |
| `GO_IMAGE_RETENTION_DAYS` | 本地图片和视频保留天数。 |
| `GO_VIDEO_REVIEW_MODEL` | 视频内容核对使用的 ChatGPT Web 对话模型，默认 `auto`；必须支持图片输入。 |
| `GO_PROXY_URL` / `GO_PROXY_POOL` | 默认代理或逗号分隔的代理池。 |
| `GO_RESOURCE_PROXY_URL` / `GO_RESOURCE_PROXY_POOL` | 图片下载等资源请求的代理。 |
| `GO_ALLOW_ANONYMOUS` | 是否允许匿名 API，默认关闭。 |
| `GO_ALLOW_PRIVATE_IMAGE_URLS` | 是否允许读取内网图片地址，默认关闭。 |
| `ICLOUD_PRIVACY_MAIL_BASE_URL` / `ICLOUD_PRIVACY_MAIL_API_KEY` | iCloud 邮箱上游地址和后端访问密钥。 |
| `TZ` | 容器本地时区；业务请求时区按实际代理出口定位。 |

完整示例见 [.env.example](./.env.example)、[config.example.yaml](./config.example.yaml) 和 Compose 文件。`config.example.yaml` 是历史配置参考，Go 运行时保存的是 JSON；真实 `.env`、`config.json` 和 `data/` 不得提交。

## 数据、安全和升级

`data/` 包含账号 Token、Cookie、OAuth 凭据、注册恢复状态、模型目录、队列、日志和生成文件。至少备份 `data/`、`.env`、`config.json` 和反向代理配置；备份文件也要按凭据保护。

默认关闭匿名访问、私网图片 URL 和不受信任的 Host。生产环境使用 HTTPS，限制管理接口来源，不要把 Redis、图片网关或 iCloud 邮箱管理接口直接暴露到公网。

升级前排空注册、重新登录、2FA、图片和定时任务，备份后固定提交或镜像 digest 再切换；保留旧镜像作为回滚点。回滚只切换镜像和配置指针，不要用旧快照覆盖已经产生的新数据。维护期间使用维护标记暂停新的写入和图片到期清理，验证完成后清除该标记；清理调度检测到维护结束后，继续按原保留期处理到期图片和终态任务。

## 开发和测试

```bash
go test ./...
go vet ./...
CGO_ENABLED=0 go build -trimpath -o gptgrok2api ./cmd/gptgrok2api

npm --prefix web-vue ci
npm --prefix web-vue run build
npm --prefix web-vue run test:session-import
npm --prefix web-vue run test:account-relogin
npm --prefix web-vue run test:cpa-binding
npm --prefix web-vue run test:registration-compensation
npm --prefix web-vue run test:registration-schedule
npm --prefix web-vue run test:log-images
npm --prefix web-vue run test:account-quotas
npm --prefix web-vue run test:account-edit
npm --prefix web-vue run test:account-progress-layout
```

Docker 使用 `Dockerfile` 或 `Dockerfile.golang` 构建 Go 后端和 Vue 前端，后端以 `CGO_ENABLED=0` 编译，ARM64 不需要额外 C 编译库。

## 许可证

请保留 [LICENSE](./LICENSE) 和 [GROK2API_LICENSE](./GROK2API_LICENSE)，并按其中条款使用和分发。

### Grok 账号列表的数据含义

账号管理的创建时间来自 CFM 首次保存账号记录的 `created_at`，导入账号为入库时间。最近调用与成功/失败次数来自 Grok 调用池已记录的请求结果（含重试、参考图上传，不含额度查询和登录验证）；历史未记录数据不补算，显示“暂无记录”。调用统计采用内存更新与合并落盘。账号管理仅保留 OAuth 状态，OAuth 额度与重置周期统一放在 OAuth 接入页，分别显示“待查询”“上游未提供”或“查询失败”。“加入调用池/同步调用池”同步现有 SSO 和配置供请求调度，不重新注册、不执行登录验证，也不解除异常或禁用状态。


## Grok 浏览器会话队列

注册、后台 xAI OAuth 及旧版 Turnstile/SSO 浏览器路径共用 Worker 的 FIFO 队列。`GROK_BROWSER_CONCURRENCY` 默认 1，必须与实际许可容量匹配；当前单进程 Worker 保持一个队列，不能通过增加 Uvicorn worker 数突破许可。注册从浏览器启动到最终关闭持续占有名额，OAuth 在浏览器准备完成后才申请设备码。

页面等待阶段显示“等待浏览器会话释放”，启动阶段显示“正在启动浏览器”。只对启动前明确的 `session limit reached` 等待 240 秒后再次尝试启动；不重放注册、验证码或 OAuth 确认操作。浏览器队列最多等待 8 分钟，之后返回等待超时。注册还受原任务整体超时约束。Go 每秒查询同一预约；取消、等待超时或启动响应丢失会请求释放，失联预约 45 秒过期，未关闭的活动浏览器最多保留 20 分钟。关闭操作单次最多等待 8 秒；超时或异常时继续占有名额，后台清理确认关闭后才放行。关闭长期无法确认时需检查 Worker，健康接口的 capacity 会保持 0。

新版 app 与 cfm-browser-worker 必须一起发布（新增内部浏览器预约接口及 browser_sessions.py）；旧 Worker 会拒绝预约，应用给出明确浏览器准备错误。日常 OAuth 的直连/账号绑定路由和注册环境参数各自保留。

CLI 额度查询与调用使用当前协议请求头，默认版本 `1.0.70`（2026-11-02 验证）；必要时可设置 `CFM_XAI_CLI_CLIENT_VERSION` 为有效的三段版本号。HTTP 426 属于客户端协议不兼容，403 表示权限拒绝，均不能直接当成零额度或凭据失效。对 403 不自动刷新凭据并重放调用。CPA 同步仅传递凭据；本次直接上游调用成功证明该账号当时可用，实际总量及是否消耗某项共享权益仍未由 billing 返回。

Grok 图片和视频的内容核对共用“系统设置 → 基础配置 → Grok 图片与视频内容核对”开关，沿用配置键 `video_review_enabled`（默认 `false`，无须迁移已有设置）。每个任务开始时固定开关值，保存设置对后续任务生效。GPT 生图始终不进入此流程。关闭时跳过内容哈希判断、抽帧、核对模型和内容重试；仍保留文件完整性、视频父任务/结果关联以及上游明确拒绝信号的检查。

开启后先计算内容 SHA-256：静态图片使用解码像素摘要，避免无关编码或元数据变化；GIF 使用完整文件摘要；MP4 使用实际媒体数据摘要，排除签名元数据。对同一内容和同一请求（模型、提示词、参考图字节及生成参数），复用 `data/grok_media_reviews/` 中已确认的核对结论，无需再次上传/调用模型。每条记录包含来源任务、原判断依据和策略版本。明确不符的哈希长期保留；未知或解析失败不进入缓存。不同提示词必须重新核对，避免将“人像请求中错误返回的猫”永久误封为不能用于猫咪请求的内容。旧 `video_rejections/` 中缺少复核证据的全局记录不再直接用于新任务拦截。

缓存未命中时，生成图片或从实际视频解码的 6 帧，与提示词及全部参考图一起送至 CFM 已有 ChatGPT Web 多模态账号。核对模型沿用 `GO_VIDEO_REVIEW_MODEL`，默认 `auto`；这是 Grok 结果的核对器，不是对 GPT 生图结果进行审核。只判断主要主体、场景和活动是否相关，不验收人物身份、服装、动作顺序、镜头或画质细节。核对回复包含 `verdict`、`frames_reviewed`、`references_reviewed`、`reason`，以及主要意图 `expected`、实际画面 `observed`、判断依据 `basis`。解析器接受完整 JSON 前后的说明文字、代码围栏（含未闭合的围栏）、额外字段、大小写及空格差异、尾随逗号、相同值的重复字段，以及单层或有限层数的结果包装。`reason` 的缺省或非标准写法不会推翻明确相关的 `matched` 结论；明确相反的原因、细节不符式拒绝仍需复核。画面和参考图数量以 CFM 实际送审清单为准，模型漏报、数字字符串或自报计数不符只记诊断，不导致结果失败。必须存在完整 JSON 内的明确结论；冲突的结论/重复字段、未知结论、真正截断的 JSON 或缺少结论仍视为核对故障。回复最多保留 16 KiB，格式归一化的依据与脱敏原回复一起显示在日志中。

第一次核对无法解析、结论不确定或明确不符时，最多再进行一次独立核对。任一次明确相关即可通过；只有两次明确不符且都有可读的画面依据才认定为替代内容。确认不符后立即停止交付，不重新生成、不换渠道、不换账号；多图请求不补生成被拒绝的成员。每次生成和复核分别预留、结算相应上游额度。不符时返回 `video_content_mismatch` / 图片错误消息 `image_content_mismatch`；核对故障或证据不足单独返回 `video_content_unverified` / `image_content_unverified`，不会写成“已判定为占位内容”，也不会凭解析失败放行。上游失败、取消或额度不可用不会额外重放生成。

仅缓存未命中时才预留核对账号，视频还需要本机 `ffmpeg` / `ffprobe`（Docker 镜像已包含）。每进程最多 2 个并行核对会话，每次模型核对最多 150 秒，抽帧最多 40 秒，视频任务总期限 12 分钟、Grok 图片流程总期限 15 分钟。视频上游达到 100% 后仍保持 `in_progress`，只有完成核对并保存才变为 `completed`。核对器或解码工具缺失时，可能已消耗生成额度，但不会交付未经要求核对的结果。

“日志管理 → 日志详情 → Grok 内容核对证据”展示每次生成的结论、判断依据、实际送审图片/视频帧、参考图、核对回复（脱敏且限制长度）、文件与内容 SHA-256、请求 SHA-256，以及缓存来源任务。拒绝结果不进入公开图库；送审图片/视频帧存于 `data/log_input_images/`，仅管理员可访问，沿用图片保留时间清理。哈希记录不随预览到期删除，到期预览显示不可用。系统不保存完整失败视频、原始 SSE、Cookie、SSO 或签名链接。日志中的核对文本属于用户内容，只对管理员展示。

视频诊断按任务持久化到 `data/video_tasks/`，终态日志写到 `data/video_logs/`；图片使用原有调用日志 `logs.jsonl`，均可在日志管理查看。成功与失败只记录一次终态；重启恢复已完成任务，未完成视频任务标记 `video_interrupted`，不擅自重新生成。新目录应随 `data/` 备份。模型核对与抽帧不能保证零误判；`matched` 仅表示主要内容相关，不保证每个细节符合提示词。

### 邮箱注册预留与账号占用

邮箱资产的 GPT/Grok“已占用”仅来自已保存账号的 active 关联。Grok 的 reserved 预留只保护正在执行的注册，页面显示“注册预留，未占用”，并阻止并发重复分配和删除。单次注册失败且没有保存账号结果后即释放预留，等待自动重试期间也不保留；旧 signup/SSO 失败记录不再阻止释放。重试执行前必须重新取得原邮箱的预留，若已被其他任务使用则不能抢占或继续注册。已保存 SSO 后校验失败仍保留账号占用。启动及核对现有邮箱时自动清理历史失败任务的遗留预留，不新增邮箱状态，不改变另一渠道的占用、禁用或“已使用”记录。

## 双实例发布交接

App 与共享 Worker 使用 [配套发布入口](deploy/release.py)。命令、计划和故障处理见
[发布工具](deploy/release-tools/PAIRED.md)，仅更新 App 时可使用[蓝绿发布工具](deploy/release-tools/ROLLING.md)。

```sh
# 从已审阅的 CFM 检出安装工具并按需同步 Worker 字体，目标主机和路径由部署环境提供。
./deploy/release-tools/install.sh "$CFM_DEPLOY_HOST" "$CFM_RUNTIME_ROOT"
./deploy/release-tools/install-paired.sh "$CFM_DEPLOY_HOST" "$CFM_RUNTIME_ROOT"
./deploy/release-tools/sync-mac-fonts.sh "$CFM_DEPLOY_HOST" "$CFM_SOURCE_DIR"

# 在部署主机的候选检出中，传入本批已审阅的发布计划。
python3 deploy/release.py --root "$CFM_RUNTIME_ROOT" reviewed.json
"$CFM_RUNTIME_ROOT/tools/deploy.sh" status
```

安装器可选第三个参数叠加宿主机的 Compose 网络配置。重新安装工具后，从部署主机采集
`rolling-deploy.py` 的 SHA-256，并在计划中填入宿主机共用的备份锁路径。

支持稳定入口后的蓝绿槽位与 JSON 单写入租约：旧业务自然排空，新请求在交接时有限排队，候选取得租约后加载最终数据，发布不会改写用户调度开关。首次从无协议版本迁移仍需一次维护升级；默认启动方式保持兼容。环境变量、状态与失败边界见 [发布交接协议](docs/rolling-deployment.md)。


## Adobe Firefly Web Free

Adobe 账号注册、账号管理和共享浏览器维护已作为第三渠道接入。使用说明、免费模型范围、
内部渠道路由与已知验证边界见 [Adobe 接入](docs/adobe/README.md)。Adobe HME、重新登录与生成会话修复
`10be7fd` 已于 2026-11-11 上线验证；`main` 同时整合该修复与三平台账号默认出口规则。

共享浏览器服务现在名为 `cfm-browser-worker`，Grok 与 Adobe 共用单会话队列、分别保存资料。
`CFM_BROWSER_WORKER_URL` 优先于旧 `CFM_GROK_BROWSER_URL`；Compose 保留旧 DNS 别名，源码目录
仍为 `grok-browser/`。本地依赖、构建与验证均在 Docker 内执行。


## 视频提交响应丢失后的查询（2026-11-16）

提交 `POST /v1/videos` 前由客户端保存稳定任务键，并在 `Idempotency-Key` 头或
`client_task_id` 表单字段中发送。正常取得视频 ID 后继续使用原有 `GET /v1/videos/{id}`。
如果提交响应丢失，可使用同一 API 身份调用
`GET /v1/videos?client_task_id=<原任务键>`，返回原任务的相同状态结构。
查询不会发起生成、恢复轮询或改变任务状态；不同调用身份即使知道相同键也返回 404。
键长度为 1–128 字节，省略、空值和重复参数返回 400。旧任务未保存键时不能用该入口查找。
注册密钥沿用稳定身份 ID；无注册身份的历史格式密钥按密钥摘要隔离，轮换此类密钥会改变任务身份。
匿名调用不支持按键创建或查询任务（401），无键创建和原有按视频 ID 访问的能力保持。
旧版本保存为 `anonymous` 的任务无法安全归属某个历史格式密钥，不自动认领或删除；
按键查询返回 404，历史格式密钥重复提交相同旧键返回 409，避免再发生成请求。
这些旧记录仅沿用既有允许的匿名按 ID 入口或人工处理，不借助本接口扩大访问权限。
404 只表示本次未找到记录，不能证明上游从未受理；客户端应有界观察原任务并保持未知状态，
不能因此自动换键重发。此配套改动与 Lumovart 一起本地验证，生产启用前需要先发布 CFM。
