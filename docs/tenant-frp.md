# Pi 内网部署与 FRP 穿透（liuhongtian.com）

**公网服务器保留现有的 80 和 443 服务，Pi 单独使用 TCP 8443。** 内网服务器运行 Pi 和每用户独立容器。公有云服务器复用现有 frps，新增 Nginx 和一个 frpc 访问端。本文按仓库中两份 Compose 配置的默认值编写，未核验线上 DNS、证书、端口占用或已有 frps 的实际配置。

## 地址速查

| 用途 | 默认地址 | 使用说明 |
|---|---|---|
| 工作区域名后缀 | `pi.liuhongtian.com` | DNS 泛解析记录为 `*.pi.liuhongtian.com`，根域名不对应用户 |
| Alice 的桌面连接地址 | `https://alice.pi.liuhongtian.com:8443` | 在「设置 → 远程工作区」填写完整地址，保留端口 |
| Bob 的桌面连接地址 | `https://bob.pi.liuhongtian.com:8443` | 将用户名替换为管理页中已启用的实际账号 |
| 自助注册与注销 | `https://accounts.pi.liuhongtian.com:8443` | 默认关闭，启用企业 SSO 时不可用 |
| FRP 控制连接 | `frp.liuhongtian.com:7000` | 两端 frpc 的预设目标，部署前对照已有 frps 确认 |
| 用户管理后台 | `http://127.0.0.1:30883` | 仅内网宿主机回环访问，需使用下文命令获取带令牌的完整链接 |

## 流量路径与端口

云端 Nginx 终止 HTTPS，可读取请求内容。两个 frpc 通过已有 frps 建立 [STCP 隧道](https://gofrp.org/zh-cn/docs/examples/stcp/)。新增用户时，Pi 网关按请求中的域名选择对应容器，无需为每个用户增加 FRP 代理。

```text
Pi Agent Desktop → https://alice.pi.liuhongtian.com:8443
  └─ 公有云 Nginx（edge）→ 云端 frpc（visitor）
      └─ 已有 frps（默认 frp.liuhongtian.com:7000）
          └─ 内网 frpc（Linux 宿主机网络）
              ├─ pi-workspace → 127.0.0.1:30880 → gateway:8080 → pi-alice:30141
              └─ pi-accounts  → 127.0.0.1:30884 → admin:30884
```

| 位置 | 监听端口 | 可达范围 |
|---|---|---|
| 公网主机 → Nginx 容器 | `8443 → 8443` | 本方案唯一新增的公网入口，工作区和自助服务共用 |
| 云端 visitor | `127.0.0.1:30880`、`127.0.0.1:30884` | 与 Nginx 共用容器网络命名空间，未发布到公网宿主机 |
| 内网宿主机 | `127.0.0.1:30880`、`127.0.0.1:30884` | 内网 frpc 分别连接工作区网关和自助服务 |
| 内网宿主机 | `127.0.0.1:30883` | 用户管理，不配置 STCP 转发 |
| Docker 内部网络 | `gateway:8080`、`pi-用户名:30141` | 网关与各用户 Pi 实例 |
| 企业功能内部网络 | `gateway:8081`、`admin:30885` | 模型网关和企业服务，按配置启用，不向公网发布 |

两端的 `127.0.0.1` 指向不同的网络空间。云端 Nginx 将 `accounts.pi.liuhongtian.com` 转给 `pi-accounts`，将用户子域名转给 `pi-workspace`。无需在 frps 上开放 30880 或 30884。

## 配置文件位置

| 部署位置 | 文件 | 作用 |
|---|---|---|
| 内网 `deploy/tenants/` | [compose.yaml](../deploy/tenants/compose.yaml) + [compose.frp.yaml](../deploy/tenants/compose.frp.yaml) | 合并启动多用户服务和内网 frpc，读取 `deploy/tenants/.env` |
| 内网 `deploy/tenants/frp/` | [provider.toml](../deploy/tenants/frp/provider.toml) | 定义两条 STCP 代理及其内网目标 |
| 公网 `frp/` | [compose.yaml](../deploy/tenants/frp/compose.yaml) | 启动 `edge` 和 `visitor`，读取公网主机的 `frp/.env` |
| 公网 `frp/` | [visitor.toml](../deploy/tenants/frp/visitor.toml) 和 [nginx.conf](../deploy/tenants/frp/nginx.conf) | 配置 STCP 访问端、证书路径和域名分流 |

## 部署前

- 两台主机均使用 Linux 容器及 Docker Compose 2.36+。只在内网主机运行多用户控制器。公网主机只需复制仓库中的 [frp 目录](../deploy/tenants/frp)，包括隐藏文件 `.env.example`。不要复制用户数据、管理链接或企业密钥到公网主机。
- 确认公网 TCP 8443 空闲并放行，建议限制来源。已有 frps 控制端口应允许两端 frpc 访问，包括云端 Docker 容器。
- DNS 添加 `*.pi.liuhongtian.com` 指向公网服务器。若发布 AAAA，确认 IPv6 也能访问。请使用直接解析，避免额外 CDN 引入缓冲或端口限制。根域名 `pi.liuhongtian.com` 不对应用户工作区。
- 在公网服务器准备覆盖 `*.pi.liuhongtian.com` 的证书和私钥。已有 `*.liuhongtian.com` 不能覆盖这一级。建议使用 DNS-01 签发和续期，避免占用 80、443。证书文件与 frps 隧道证书用途不同。
- 现有 frps 需支持 STCP、token 认证和 TLS，允许代理名 `pi-workspace`、`pi-accounts`。无需新增 TCP 映射或改全局 `proxyBindAddr`。内置 frpc 版本为 v0.72.1，部署前核对现有 frps 兼容性。若现有服务仅支持 OIDC 或要求双向 TLS，需先适配两个 TOML 的认证配置。

## 两端共有配置

参考 [.env.example](../deploy/tenants/frp/.env.example)。分别在上表指定的位置创建文件，限制读取权限，不要提交到 Git。以下是模板默认值，两个空白密钥必须在部署前填好。

```dotenv
FRP_SERVER_ADDR=frp.liuhongtian.com
FRP_SERVER_PORT=7000
FRP_TLS_NAME=frp.liuhongtian.com
FRP_TOKEN=
PI_STCP_KEY=
PI_FRP_HTTPS_PORT=8443
FRP_PRIVATE_CA=
```

如果 8443 也被占用，在两台主机同步修改 `PI_FRP_HTTPS_PORT` 并重新运行各自的 Compose 启动命令。公网 Compose 只更改宿主机映射，Nginx 容器内仍监听 8443。内网 Compose 会将该值传给 `PI_PUBLIC_HTTPS_PORT`，用于生成工作区地址和校验请求来源。同步更新防火墙、已保存的桌面连接和下文的验证地址。

| 变量 | 填写方法 |
|---|---|
| `FRP_SERVER_ADDR` | 实际 frps 地址。默认假设 `frp.liuhongtian.com`，需自行解析或改为真实地址。云端 visitor 在容器中运行，不能用 127.0.0.1 表示宿主机，可用可达的主机地址。 |
| `FRP_SERVER_PORT` | 已有 frps 控制端口，示例 7000。 |
| `FRP_TLS_NAME` | 已有 frps 服务端证书覆盖的 DNS 名称。两端均校验该证书。 |
| `FRP_TOKEN` | 现有 frps 的 token，两端均需填写。含特殊字符时注意 Compose 的引号及 TOML 转义。 |
| `PI_STCP_KEY` | 单独生成的高强度随机密钥，两端相同。建议使用密码管理器生成 64 位随机十六进制字符串。 |
| `PI_FRP_HTTPS_PORT` | 公网 HTTPS 端口，默认 8443。 |
| `FRP_PRIVATE_CA` | 默认使用系统信任库。私有 CA 时填 1，并将签发 frps 证书的 CA 公钥证书放到两端 frp 目录的 `trust/frps-ca.crt`，应允许容器 UID 65532 读取。 |

**如果 frps 使用默认临时证书，不能直接通过这里的校验。** 请先按 [FRP TLS 文档](https://gofrp.org/zh-cn/docs/features/common/network/network-tls/) 在已有 frps 配置中设置 `transport.tls.certFile` 和 `transport.tls.keyFile`，使用覆盖 `FRP_TLS_NAME` 的证书。公网网站的证书不会自动用于 frps。修改共享 frps 配置前先检查其他客户端兼容性。切勿将私钥复制到内网 frpc。

## 1. 内网服务器

进入仓库的 `deploy/tenants`。首次部署将 `frp/.env.example` 复制为 **`deploy/tenants/.env`**，已有文件则合并变量，保留企业配置、原项目名和卷路径。填好后执行：

```sh
docker compose -f compose.yaml -f compose.frp.yaml config --quiet
docker compose -f compose.yaml -f compose.frp.yaml up -d --build
docker compose -f compose.yaml -f compose.frp.yaml exec admin cat /tmp/admin-url
```

后续管理操作都要带这两个 `-f` 参数。覆盖文件固定使用 `PI_DOMAIN=pi.liuhongtian.com` 和 `PI_HTTPS=external`。首次部署建议在管理页添加测试用户 alice。管理链接仅在内网主机回环地址可用。可通过 VPN 或 SSH 本地端口转发访问，参见[管理说明](tenant-deployment.md#可视化用户管理)。登录信息复制结果包含公网端口。

已有状态卷中的旧域名或非 external 模式不会被自动覆盖。请先备份并停止原部署，在维护窗口核对原 `accounts.json` 的 `domain` 和 `https`，迁移时保留原项目 ID、用户和数据卷。不要在同一份数据上同时运行两个管理服务，不要使用 `down -v`。若不迁移旧环境，请在独立服务器全新安装。

## 2. 公网服务器

进入复制好的 `frp` 目录，将 `.env.example` 复制为 **`frp/.env`** 并填好。将网站完整证书链保存为 `certs/fullchain.pem`，私钥保存为 `certs/privkey.pem`，使用目录中真实文件，避免链接指向挂载目录外。限制私钥读取权限。

```sh
docker compose config --quiet
docker compose up -d
docker compose exec edge nginx -t
docker compose logs --tail 50 visitor
```

入口只发布一个 HTTPS 端口。Nginx 保留带端口的 Host 和原始 Origin，关闭代理缓冲并允许长连接。证书续期后更新文件并执行 `docker compose exec edge nginx -s reload`。两端配置变化时重新运行对应的 Compose up 命令，单独改动挂载的 TOML 后需重启相应的 frpc 或 visitor。

## 3. 验证和排错

在外部网络验证（不要加 `-k`）：

```sh
curl -i https://alice.pi.liuhongtian.com:8443/api/web-auth
```

已启用用户应返回 200 且 `enabled` 为 true。桌面端填写 `https://alice.pi.liuhongtian.com:8443`，验证登录、流式回复、上传和远程终端。管理页手动启用自助服务后才可使用 `https://accounts.pi.liuhongtian.com:8443`。企业 SSO 启用时该服务关闭。公网自助注册会授予终端和内网出站能力，建议保持关闭，先在专用隔离网段实施出站限制。本配置不会修改内网防火墙。

- TLS 错误请分别检查客户端到 Nginx 的通配符证书和 frpc 到 frps 的证书，二者独立。
- 502 或连接被重置时查看两端 frpc 日志、frps 认证和 STCP 密钥，确认云端容器也能访问 frps。内网执行 `docker compose -f compose.yaml -f compose.frp.yaml logs --tail 50 frpc admin`。分享日志前脱敏。
- 421 或 403 时检查用户是否启用、两边端口是否一致、浏览器地址和 Host 是否含端口。不要把公网端口去掉，也不要重写 Origin。
- 内网已有服务占用 30880、30883、30884 时，先解决冲突再部署。不要将控制器或 Docker Socket 加入穿透规则。

开发验证可在构建多用户镜像并拉取测试镜像后运行 `node e2e/tenant-enterprise.mjs --frp`。测试使用临时 OpenSSL 证书、独立 Docker 项目及随机回环端口，不连接实际的 frps。
