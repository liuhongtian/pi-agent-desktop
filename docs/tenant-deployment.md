# 使用 Docker Compose 部署多用户 Pi 服务端

在 Linux 容器模式下安装 Docker Engine 和 Docker Compose 2.36+。准备完整源码后进入 `deploy/tenants`。主机无需安装 Node.js、Go、npm 或额外脚本工具。根目录的 `compose.yaml` 仍用于单用户场景。

企业部署请同时参阅[企业登录、统一模型网关、配额与审计](tenant-enterprise.md)。未启用企业配置时保留原有密码登录和个人模型配置。

内网服务器通过现有 frps 发布工作区时，请使用 [FRP 专用部署](tenant-frp.md)。该方案使用独立的公网 HTTPS 8443 端口，不占用公网 80、443。

## 一键启动

```sh
cd deploy/tenants
docker compose up -d --build
docker compose exec admin cat /tmp/admin-url
```

第一条 Compose 命令构建并运行服务，第二条只读取管理链接。默认使用本机模式。**公网新部署**在首次启动前，在此目录创建 `.env`，将示例域名改为自己的域名。

```dotenv
PI_DOMAIN=pi.example.com
PI_HTTPS=public
PI_SELF_LIMIT=10
PI_TENANT_IDLE_SECONDS=1800
```

配置 `*.pi.example.com` 的 DNS 指向服务器，或逐个配置 `accounts.pi.example.com` 和用户子域名。公网模式需要 TCP 80、443，Caddy 按实际启用的站点申请证书。开放注册前确认 DNS、证书签发额度、主机容量和网络访问策略。已有代理选 `external`，只在本机试用选 `local`。

初次构建需要访问 Docker Hub、npm 和 Debian 软件源。镜像使用 `node:22-bookworm-slim`、`golang:1.25-alpine`、`docker:29-cli` 和 `caddy:2-alpine`。前三个准备服务 runtime、gateway、tls 成功退出是正常现象。admin 常驻，自动启动一个由配置中的随机项目 ID 标识的工作区 Compose 项目。没有启用账号且自助服务关闭时，只有管理服务和网关常驻。添加用户或开启自助服务后会按需创建 HTTPS 入口。

## 可视化用户管理

在服务器本机打开上述完整链接。管理页仅发布到 `127.0.0.1:30883`，远程访问时在自己的电脑建立 SSH 隧道，再打开链接。

```sh
ssh -N -L 127.0.0.1:30883:127.0.0.1:30883 admin@your-server
```

链接包含仅本次进程有效的管理令牌，服务重启后重新获取。不要将管理端口反代到公网或转发管理链接。只有管理容器挂载 Docker Socket，该权限可控制宿主机。请在专用主机上运行，限制 Docker 管理权限。托管任意公网用户之前应额外部署网络访问控制、配额和更强的沙箱。

| 管理操作 | 自动执行的变更 |
| --- | --- |
| 新增用户 | 创建独立容器、网络、配置卷和工作区卷，更新网关和 HTTPS 站点 |
| 停用 | 移除路由和用户容器，保留账号和卷 |
| 恢复 | 使用原卷启动容器，生成新密码 |
| 重置密码 | 重新创建该用户的容器，使旧密码和会话失效 |
| 删除 | 输入用户名确认，移除账号、路由及容器，保留数据卷并永久保留用户名，防止旧数据被复用 |

变更自动提交。管理页的「应用配置」用于失败重试和人工同步。若同步失败，旧容器和旧密码可能仍有效，请检查镜像、端口和 Docker 状态，刷新后重新应用。切换路由时已有连接可能短暂中断。将新增或恢复时显示的地址及随机密码安全交付给用户。桌面端在「设置 → 远程工作区」连接个人地址，登录后选择 `/workspace`。

## 远程开发和空闲管理

更新时请一并构建运行镜像、管理镜像并重新部署，选择没有运行任务的维护时段。新管理服务依赖运行镜像内的 `bin/tenant-runtime.mjs`。使用步骤见[远程开发说明](remote-workspaces.md#在远程工作区开发)。

每个账号的容器保留一个轻量 TCP 监听进程。启动时先运行 Pi，确保自动计划可以在用户登录前恢复。默认连续 1800 秒无客户端连接且 Pi 确认可安全释放时，关闭该账号的 Pi 工作进程。下一次实际请求会重新启动它，初次连接可能稍慢。容器仍显示运行中，持久卷、登录凭证和用户地址不变。将 `PI_TENANT_IDLE_SECONDS` 设为 `0` 可禁用自动休眠。

客户端连接（含 SSE）、会话创建、驻留会话、排队消息、子代理、终端、正在执行的定时任务或已启用的单次及周期计划都会阻止休眠。只配置手动任务不会阻止休眠。空闲检测失败时保持运行。终端断线两分钟后若仍有子进程，延后清理。主动停用、注销、升级、管理员停止容器和主机故障不在空闲保护范围内。

可通过 `docker compose exec admin node scripts/tenants.mjs status` 查看工作区项目，使用 `docker logs <用户容器名>` 查找 `[tenant]` 开头的启动和休眠记录。

## 自助注册与注销

管理页的「启用自助服务」同时开放两个接口和网页，默认关闭。「停用自助服务」同时关闭两者，已有账号仍可登录。保留子域名 `accounts`，若旧部署已占用该名字，先处理冲突。内置 HTTPS 模式下访问 `https://accounts.pi.example.com/`。外部代理模式将该独立域名反代到 `127.0.0.1:30884`，保留 Host 和 Origin，禁止转发到 30883。

| POST 接口 | JSON 请求示例 | 成功结果 |
| --- | --- | --- |
| `/api/register` | `{"name":"alice"}` | 返回个人 `origin` 和随机 `password`，请立即保存 |
| `/api/unregister` | `{"name":"alice","password":"当前密码","confirm":"alice"}` | 返回 `deleted`，账号不可恢复 |

仅接受 `Content-Type: application/json`，浏览器请求须同源。注销要求启用中的账号、当前密码和同名确认，不接受登录 Cookie 代替密码。注销和管理员删除采用相同的数据保留策略。成功返回 HTTP 202 表示账号配置已持久化，随后自动同步容器。若容器长时间未就绪请联系管理员，配置未同步时新请求将收到 503。关闭时接口不可用，内置 HTTPS 可能直接移除站点。

开启后，所有可访问注册页的人都可以获得终端和出站网络权限。默认自助注册账号上限为 10（包含停用账号），可设置 `PI_SELF_LIMIT`，每分钟全局最多 20 次自助请求。管理员创建账号不计入此限制。删除后的卷仍占用空间，需要按数据保留策略另行清理。建议仅向可信组织成员开放。

## 运维和迁移

以下命令在 `deploy/tenants` 目录执行。

```sh
docker compose ps -a
docker compose logs --tail 100 admin
docker compose exec admin node scripts/tenants.mjs status
docker compose exec admin node scripts/tenants.mjs list
docker compose exec admin node scripts/tenants.mjs apply
docker compose down
docker compose up -d --build
```

正常停机时管理服务会关闭工作区项目，保留命名卷。不要执行 `down -v`。异常断电后检查工作区项目状态。更新前备份管理卷 `tenant-state` 中的 `accounts.json` 和所有工作区项目卷，包括停用、已删除用户的卷和 `caddy-data`。账号配置含明文密码和项目 ID，备份须加密。还原时保留原项目 ID 和卷名。若通过 `render` 生成快照，快照同样含密码，不要分享、提交或用于覆盖新配置。

`PI_DOMAIN` 和 `PI_HTTPS` 仅首次初始化使用。旧部署迁移时先停止原管理进程，确认同一 Docker 主机和原始项目 ID，备份后将原 `accounts.json` 复制到新的专用目录，在 `.env` 中指定 `PI_STATE_DIR=/绝对路径/专用目录`。目录和文件应归容器内的 root 所有，权限分别为 0700、0600。不要在同一项目上并行运行多个管理服务。旧版手工命令仍可通过 `docker compose exec admin node scripts/tenants.mjs` 调用，手工修改后需执行 `apply`，不要和管理页或自助写入并发使用。

## 选择 HTTPS 入口

| 模式 | 监听地址 | 证书与用途 |
| --- | --- | --- |
| `local`（新建默认） | 127.0.0.1 的 80、443 | Caddy 内部 CA，用于本机试用 |
| `public` | 所有接口的 80、443 | Caddy 为启用的具体域名申请和续期公共证书 |
| `external` | 127.0.0.1 的 30880 | 由已有 Nginx 等终止 TLS，兼容旧部署 |

内置 Caddy 通过入口网络访问 Go 网关，开启自助服务时还会通过控制网络访问独立的 30884 监听端口。用户容器各自使用独立网桥，不加入控制网络。Caddy 的证书和私钥保存在独立的 `caddy-data` 卷，不要将该卷挂到用户容器。停用全部账号并关闭自助服务时不启动 Caddy，保留证书卷。

### 本机试用

将 `accounts.pi.test` 和需要使用的用户地址（例如 `alice.pi.test`、`bob.pi.test`）通过本地 DNS 或 hosts 指向 `127.0.0.1`。不要使用 `.localhost` 作为容器后端域名。创建首个用户或启用自助服务后，在 `deploy/tenants` 下用 PowerShell 导出本次部署的 CA 公钥证书。

```powershell
docker compose exec -T admin node scripts/tenants.mjs ca | Set-Content -Encoding ascii "$HOME/pi-local-ca.crt"
```

仅在确认该 CA 由自己控制且妥善保护其私钥后，才将其加入 WebView 所使用的系统信任库。Windows 可在 PowerShell 中执行以下命令。信任根证书会扩大当前用户的信任范围，试用结束后移除它。

```powershell
Import-Certificate -FilePath "$HOME/pi-local-ca.crt" -CertStoreLocation Cert:\CurrentUser\Root
```

完全退出桌面端并重新启动，连接 `https://alice.pi.test` 或 `https://bob.pi.test`。远程工作区探测同时使用 Node 默认根证书和系统信任库，Windows 上无需另设 `NODE_EXTRA_CA_CERTS`。只想自动验证的用户可直接运行文末的 `--https` 测试，无需改动 hosts 或信任库。

### 外部代理示例

为工作区配置以下 Nginx 转发。若启用自助服务，请另设 accounts 精确域名转发至 30884。

```nginx
server {
    listen 443 ssl;
    server_name *.pi.example.com;
    ssl_certificate /etc/nginx/certs/pi-chain.pem;
    ssl_certificate_key /etc/nginx/certs/pi-key.pem;
    client_max_body_size 100m;
    location / {
        proxy_pass http://127.0.0.1:30880;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_read_timeout 1h;
    }
}
```

桌面端按[远程工作区说明](remote-workspaces.md)连接，例如 Alice 使用 `https://alice.pi.example.com`，登录后选择 `/workspace`。只在实例内配置该用户自己的模型、Git 和 MCP 凭证。每位用户有独立的 `/home/node` 和 `/workspace`，不要将宿主机目录、Docker Socket 或其他人的卷挂入实例。

## 隔离范围

用户容器以非 root 身份运行，根文件系统只读，不授予额外能力。每个实例默认限制 2 CPU、2 GiB 内存、256 个进程。持久卷没有硬性磁盘配额，需另行配置宿主机存储配额。各用户容器位于不同网桥，仍可出站访问模型和代码服务。按部署环境限制到内网、宿主机管理服务和云元数据地址的出站访问。容器共享宿主机内核，面向不互信的公网用户应另行使用更强的沙箱或虚拟机边界。

## 开发回归测试（从仓库根目录运行）

```sh
node --test scripts/tenants.test.mjs lib/remote-workspaces.test.mjs app/api/web-auth/route.test.mjs
go -C deploy/tenants/gateway test ./...
docker build -t pi-tenant-gateway:phase2-test deploy/tenants/gateway
node e2e/tenant-isolation.mjs
node e2e/tenant-isolation.mjs --pi
node e2e/tenant-isolation.mjs --https
node e2e/tenant-isolation.mjs --development
node --test scripts/tenant-admin.test.mjs
node e2e/tenant-admin.mjs
node e2e/tenant-admin.mjs --docker
node e2e/tenant-server.mjs
```

Docker 测试使用随机项目和临时卷，退出时仅清理测试项目。默认使用 Alpine 测试服务，带 `--pi` 使用预先构建的 `pi-tenant-runtime:local` 镜像并检查真实登录、跨用户会话拒绝和旧凭证失效。`--https` 通过本机随机端口和临时 CA 验证完整 Caddy 链路。上线前还需从桌面端通过实际域名验证两位用户的会话、同名文件和流式回复。
