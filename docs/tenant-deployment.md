# 在一台服务器上部署多个 Pi 工作区

适合由同一组织管理的 Linux Docker 主机。管理员在主机上维护账号，每个账号对应一个固定子域名、一个 Pi Web 容器、一个私有桥接网络、两个持久卷。网关根据域名选择实例，实例使用 Pi Web 原有的密码认证、限流和会话校验。没有开放注册或共享管理员密码。

## 可视化用户管理

在运行 Docker 的主机上，使用部署账号从仓库根目录启动管理页。

```sh
npm run tenants -- admin
```

在浏览器里打开终端输出的完整管理链接。每次启动都会生成新的管理凭证，链接仅供管理员使用。管理服务只监听 `127.0.0.1:30883`，与 Pi Web 和 Caddy 分开运行。远程服务器可在本机使用 SSH 转发，再打开终端给出的原始链接。

```sh
ssh -N -L 127.0.0.1:30883:127.0.0.1:30883 admin@your-server
```

- 已有部署会直接显示用户列表、连接地址和容器运行状态。首次使用可在页面初始化本机模式。要提供公网入口，先按下文用命令行选择域名和 HTTPS 模式。
- 点击「新增用户」，输入用户名并复制本次生成的登录信息。关闭弹窗后页面不会再显示密码。遗失密码时使用「重置密码」。
- 点击「应用配置」并确认，才会将全部已保存的变更同步到 Docker。应用前需要完成下文的镜像准备。停用会停止对应用户的任务，恢复会保留原数据并生成新密码。点击「刷新状态」查看启动结果。
- 管理页和命令行使用同一份配置。不要在应用期间通过另一个进程修改配置。旧部署首次打开时，如页面不能确认上次应用的配置，会提示重新核对。
- 在终端按 Ctrl+C 关闭管理服务。用户容器会继续运行。请勿向普通用户转发管理链接，也不要将管理端口通过公共反向代理发布。

## 首次部署

准备 Node.js 22.19+、Docker Engine 和支持 `interface_name` 的 Docker Compose 2.36+。在仓库根目录运行以下命令。已有对应版本的运行镜像时可以跳过第一行。更新本分支后需要重新构建 Go 网关。

```sh
docker build -t pi-tenant-runtime:local .
docker build -t pi-tenant-gateway:local deploy/tenants/gateway
docker pull caddy:2-alpine
npm run tenants -- init pi.test local
npm run tenants -- add alice
npm run tenants -- add bob
npm run tenants -- check
npm run tenants -- apply
npm run tenants -- status
```

`init` 只执行一次。每次 `add` 会输出该用户的 HTTPS 地址和随机密码，请通过安全渠道交付，避免将终端输出写入共享日志。管理员文件 `~/.pi-tenant-data/accounts.json` 含明文实例密码和 Compose 项目 ID，限制为部署账号可读，并与数据卷一起加密备份。Docker 管理员和实例内的进程能读取该实例的环境变量。不要复用个人密码或将组织级密钥放入运行环境。

## 选择 HTTPS 入口

| 模式 | 监听地址 | 证书与用途 |
| --- | --- | --- |
| `local`（新建默认） | 127.0.0.1 的 80、443 | Caddy 内部 CA，用于本机试用 |
| `public` | 所有接口的 80、443 | Caddy 为启用的具体域名申请和续期公共证书 |
| `external` | 127.0.0.1 的 30880 | 由已有 Nginx 等终止 TLS，兼容旧部署 |

内置 Caddy 只连接入口网络，Go 网关仅在此网络接受请求。用户容器各自使用独立网桥。生成的站点列表只含已启用的账号，Caddy 的证书和私钥保存在独立的 `caddy-data` 卷。不要将该卷挂到用户容器。停用全部账号时不启动 Caddy，保留证书卷。

### 本机试用

将 `alice.pi.test` 和 `bob.pi.test` 通过本地 DNS 或 hosts 指向 `127.0.0.1`。不要使用 `.localhost` 作为容器后端域名。启动后，在 PowerShell 中导出此部署的 CA 公钥证书。

```powershell
node scripts/tenants.mjs ca | Set-Content -Encoding ascii "$HOME/pi-local-ca.crt"
$env:NODE_EXTRA_CA_CERTS = "$HOME/pi-local-ca.crt"
```

仅在确认该 CA 由自己控制且妥善保护其私钥后，才将其加入 WebView 所使用的系统信任库。信任根证书会扩大整个系统的信任范围，试用结束后移除它。完全退出桌面端并从上述终端重新启动，让本机 Node 探测进程也能读取 CA。连接 `https://alice.pi.test` 或 `https://bob.pi.test`。只想自动验证的用户可直接运行文末的 `--https` 测试，无需改动 hosts 或信任库。

### 公共域名

部署前将用户域名的 DNS 指向服务器，确保 80 和 443 可达且未被占用。全新部署将初始化命令改为 `npm run tenants -- init pi.example.com public`，替换成自己控制的域名。Caddy 根据具体账号分别签发证书，无需通配符证书。公开 DNS 和证书透明度日志可能披露账号名。根据组织网络策略限制访问， HTTPS 本身不提供容器隔离。参阅 [Caddy 自动 HTTPS](https://caddyserver.com/docs/automatic-https)。

### 已有部署

没有 `https` 字段的旧配置沿用 `external`。迁移前先重新构建网关并释放 80、443 端口，确认域名符合目标模式，执行 `npm run tenants -- https public` 或 `npm run tenants -- https local`，再运行 `check` 和 `apply`。回退使用 `npm run tenants -- https external` 后再 `apply`。以下 Nginx 示例仅适用于 `external`，保留 Docker 网桥首个可用 IPv4 作为宿主网关。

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

## 账号操作

```sh
npm run tenants -- list
npm run tenants -- rotate alice
npm run tenants -- apply
npm run tenants -- disable bob
npm run tenants -- apply
npm run tenants -- enable bob
npm run tenants -- apply
```

一次只由一个管理员操作。命令修改本地配置，**执行 apply 并确认成功后才会生效**。`list` 显示计划状态，`status` 查看容器。停用会移除路由和运行容器并保留原卷，重新启用会生成新密码。不要把旧账号分配给新人。轮换密码或停用会中断该用户的运行任务，路由变更重新创建网关时其他用户的流连接可能短暂重连。仅让此工具管理它创建的随机 Compose 项目，apply 会清理项目内不再配置的容器。

## 隔离范围

容器以非 root 身份运行，根文件系统只读，不授予额外能力。每个实例默认限制 2 CPU、2 GiB 内存、256 个进程。持久卷没有硬性磁盘配额，需另行配置宿主机存储配额。各用户容器位于不同网桥，仍可出站访问模型和代码服务。按部署环境限制到内网、宿主机管理服务和云元数据地址的出站访问。容器共享宿主机内核，面向不互信的公网用户应另行使用更强的沙箱或虚拟机边界。

## 回归测试

```sh
node --test scripts/tenants.test.mjs lib/remote-workspaces.test.mjs app/api/web-auth/route.test.mjs
go -C deploy/tenants/gateway test ./...
docker build -t pi-tenant-gateway:phase2-test deploy/tenants/gateway
node e2e/tenant-isolation.mjs
node e2e/tenant-isolation.mjs --pi
node e2e/tenant-isolation.mjs --https
node --test scripts/tenant-admin.test.mjs
node e2e/tenant-admin.mjs
node e2e/tenant-admin.mjs --docker
```

Docker 测试使用随机项目和临时卷，退出时仅清理测试项目。默认使用 Alpine 测试服务，带 `--pi` 使用预先构建的 `pi-tenant-runtime:local` 镜像并检查真实登录、跨用户会话拒绝和旧凭证失效。`--https` 通过本机随机端口和临时 CA 验证完整 Caddy 链路。上线前还需从桌面端通过实际域名验证两位用户的会话、同名文件和流式回复。
