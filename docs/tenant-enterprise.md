# 企业管理

沿用[多用户 Compose 部署](tenant-deployment.md)。企业配置由部署管理员维护，管理页负责查看状态、用量与审计。宿主机只需 Docker 与 Compose。

## 启用和更新

1. 进入 `deploy/tenants`，创建 `enterprise` 目录，将同级的 [enterprise.example.json](../deploy/tenants/enterprise.example.json) 复制为 `enterprise/config.json`。删除不用的整个配置块，替换占位值。不要将真实密钥写入示例或提交到 Git。仅允许部署管理员读取此目录。
2. 在该目录的上一级，即 `deploy/tenants/.env` 中加入 `PI_ENTERPRISE_FILE=/etc/pi-enterprise/config.json`。这是容器路径。该配置文件只挂载到管理服务。显式指定但不可读的文件会阻止管理服务启动。启用前先关闭自助注册并核对已有用户归属。
3. 执行 `docker compose up -d --build`，再执行 `docker compose exec admin cat /tmp/admin-url`。使用新链接进入管理页，按映射创建或核对用户。在“企业管理 · 用量与审计”查看生效情况，点击“刷新状态”更新。
4. 修改文件后执行 `docker compose up -d --force-recreate --no-deps admin` 重新加载。更新会重启服务并使登录会话失效，请安排维护窗口。只点管理页“应用配置”不会重读文件。检查是否存在同步失败，旧实例可能仍在运行。不要在生产环境误删环境变量或 `oidc` 块，否则重新部署后恢复密码登录。

## 企业 SSO

支持 [OIDC](https://openid.net/specs/openid-connect-core-1_0.html) 配合 [OAuth 设备授权](https://www.rfc-editor.org/rfc/rfc8628.html)。在 IdP 中为客户端启用设备授权及 `openid` 范围，填写同一租户的 HTTPS issuer、设备授权、令牌、JWKS 地址和 clientId。默认使用公共客户端。需要表单认证时可加 `clientSecret`。签名支持 RS256、ES256。配置 `subjects` 为工作区账号到该客户端不可变 `sub` 的一对一映射，不能用显示名猜测。在停用旧账号前不要把账号转给另一人，其个人卷会保留。

工作区仍用原来的 HTTPS 地址。点击“获取企业登录码”，在系统浏览器打开显示的地址并输入本次生成的码，授权后工作区自动继续。只在确认是自己发起的请求时输入验证码。没有映射的用户无法登录。SSO 模式关闭工作区密码入口和自助注册、注销，管理员入口仍仅使用本机私有链接。登录会话仅保存在内存，最长 8 小时且不超过 ID Token 有效期。退出、账号轮换、停用或服务重启均使后续访问失效。IdP 端禁用不会即时撤销已签发会话，需要及时停用 Pi 账号。

## 统一模型网关和配额

- 填写 OpenAI 兼容的完整 Chat Completions HTTPS 地址、服务端 API 密钥和允许的模型。用户在模型选择器选择 `enterprise` 下的模型。模型上游需支持流式 `stream_options.include_usage`，返回标准的 `prompt_tokens` 和 `completion_tokens`。网关支持单候选的文本及工具调用，禁止用户自选上游。
- 每个容器使用独立调用凭据访问内部 `gateway:8081/v1`，账号停用或轮换会使旧凭据失效。不要对外发布 8081、30885 或把用户容器接入管理网络。企业网关只计量经过它的流量。自备凭据、个人模型、外部终端请求不受其配额控制。
- `monthlyTokens` 为默认每用户月总量，`quotas` 可覆盖个别用户，0 禁用。按请求开始时的 UTC 自然月结算。务必将 `contextWindow` 填为上游实际强制执行的输入加输出总上限，`maxTokens` 为输出上限。每次调用原子预留完整上下文窗口，余额不足一整窗时返回 429。上游明确拒绝的 4xx 释放预留。若断流、服务崩溃或未取得有效用量，保守保留至月末，计入预留，不虚构费用。
- `input`、`output` 是每百万 Token 的美元单价。用量按实际输入、输出乘以调用时配置的单价估算。未单独计算缓存折扣、阶梯价和附加费，请以供应商账单为准。

## 共享 Skills 和 MCP

`skills` 是短名称到完整 SKILL.md 文本的映射，`mcpServers` 使用 Pi 原有全局 MCP 条目格式。分发时统一加 `enterprise-` 前缀，技能 frontmatter 的 name 也要加此前缀。示例的技能目录为 `enterprise-review`。仅使用可信配置，命令在用户容器内运行，配置内容对该用户可读，切勿放入组织共用密钥。模型、技能与 MCP 序列化后合计最多 120000 个 Base64 字符。

容器启动时合并到个人目录，删除已撤回的托管项，保留其他个人配置。首次分发时发现同名不同内容或损坏的 JSON 会停止该用户容器，请先备份并修复配置。共享项是启动时同步的副本，用户可以在自己的容器内修改，重启时恢复。企业模型使用保留提供商名 `enterprise`。

## 审计和验证

账号操作、自助注册与注销、企业登录结果、模型调用结果和拒绝事件保存在管理服务状态卷的 `enterprise.sqlite` 中。页面显示最近 100 条，日志不包含提示词、模型输出、令牌或密码。账号操作记录配置变更，容器同步失败另记 `sync.failed`。普通密码登录、终端命令与文件内容不在本次审计范围。数据库没有自动清理或防篡改归档，请对状态卷实施访问限制及定期备份。

开发验证可在仓库根目录执行 `node --test scripts/enterprise/enterprise.test.mjs scripts/tenants.test.mjs scripts/tenant-admin.test.mjs`。完成 Compose 镜像构建后执行 `node e2e/tenant-enterprise.mjs`。后者使用随机项目和回环端口、模拟 IdP 与模型上游，退出时清理临时卷，不访问部署的用户数据。
