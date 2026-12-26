# Pi 服务端部署记录与操作手册（内网 NUC6 与公网 FRP）

部署日期为 2026-12-23。内网主机 `ubuntu-nuc6` 与公网主机 `hcss-ecs-f0aa` 已完成部署。**DNS 泛解析已生效，公网 8443 与 STCP 链路实测通过。Let’s Encrypt 公信证书与续期检查已启用，正式账号及最近一次联调见第 8 节。** 第 1 至 3 节记录内网服务及管理方法，第 4 至 6 节记录公网变更、待办及回退。

## 1. 本次部署内容

| 项目 | 实际值 |
|---|---|
| 主机 | Ubuntu 26.04.1 LTS，Linux x86_64，Docker 29.10.2，Compose 5.8.1 |
| 安装目录 | `/opt/pi-tenants`，日常命令在 `/opt/pi-tenants/deploy/tenants` 执行 |
| 主项目 | `pi-tenant-server`，常驻管理容器 `pi-tenant-server-admin-1` |
| 工作区项目 | `pi-tenants-eec609d598f5`，管理服务自动维护，常驻网关 `pi-tenants-eec609d598f5-gateway-1` |
| 持久化 | `pi-tenant-server_tenant-state` 保存账号及审计数据。新增账号后各有独立的 home 和工作区命名卷 |
| 管理页 | 内网宿主机 `127.0.0.1:30883`，仅使用带当次进程令牌的管理链接 |
| 工作区 | 内网宿主机 `127.0.0.1:30880` → Go 网关 8080 → 用户容器 30141 |
| 自助服务 | `127.0.0.1:30884`，默认关闭。公网预留 `https://accounts.pi.liuhongtian.com:8443` |
| 登录 | 初始无正式用户，使用每用户独立密码。企业 SSO、共享配置、统一模型及配额未启用 |
| 域名与 HTTPS | `PI_DOMAIN=pi.liuhongtian.com`、`PI_HTTPS=external`、`PI_PUBLIC_HTTPS_PORT=8443`。不占用现有 80、443 |
| 已有系统 frpc | 版本 0.70.0，配置 `/usr/local/etc/frpc.toml`，实际目标 `www.liuhongtian.com:7000`。原有转发保持运行 |
| Pi 专用 frpc | `ghcr.io/fatedier/frpc:v0.72.1`，Compose 的 `tunnel` profile。STCP 名称为 `pi-workspace` 和 `pi-accounts` |
| 公网入口包 | `/opt/pi-tenants/pi-frp-edge.tar.gz`，仅包含云端 Compose、Nginx、visitor 配置和无密钥模板 |

实际链路为客户端 → 公网 Nginx 的 HTTPS 8443 → 同网络命名空间的 visitor → 已有 frps → 内网 Pi 专用 frpc → 工作区网关或自助服务。管理端口 30883 不经 FRP。云端 Nginx 能读取业务内容，应交由可信人员维护。

## 2. 内网安装步骤

1. 使用 SSH 密钥连接服务器，确认 Docker、磁盘、端口和既有服务。通过现有配置确认 frps 的实际地址和认证方式。通用模板里的 `frp.liuhongtian.com` 在本次部署中已替换为 `www.liuhongtian.com`。
2. 在开发机从 `remote-workspace` 工作树构建 Linux 镜像，包含尚未提交的修改。将三个 Pi 镜像及 Caddy、frpc 一起通过 SSH 离线传输。服务端无需安装 Node.js、Go 或 npm。服务器保留 `pi-deploy.tar` 配置包及 `nuc6.tar` 镜像包，后者 SHA-256 为 `6ba42c5dc36480dfa711f0f7b5c1a7766e31842575899c39ac7520599fc67c9b`。
3. 解包配置、校验镜像并导入。下列命令仅供重建本次版本参考，日常重启不需重复导入。

   ```sh
   cd /opt/pi-tenants
   tar -xf pi-deploy.tar
   echo '6ba42c5dc36480dfa711f0f7b5c1a7766e31842575899c39ac7520599fc67c9b  nuc6.tar' | sha256sum -c -
   docker load -i nuc6.tar
   for role in admin runtime gateway; do
     docker tag "pi-tenant-$role:nuc6-20261223" "pi-tenant-$role:local"
   done
   ```

4. 在服务器本地生成权限为 0600 的 `deploy/tenants/.env`，沿用已有 frps token，另生成随机 STCP 密钥。该文件未放入配置包或文档，需单独加密备份。以下为两端部署完成后的内网非秘密配置，初次安装时尚未启用 tunnel 和私有 CA。

   ```dotenv
   COMPOSE_FILE=compose.yaml:compose.frp.yaml:compose.frp-offline.yaml
   FRP_SERVER_ADDR=www.liuhongtian.com
   FRP_SERVER_PORT=7000
   FRP_TLS_NAME=www.liuhongtian.com
   PI_FRP_HTTPS_PORT=8443
   FRP_PRIVATE_CA=1
   COMPOSE_PROFILES=tunnel
   ```

5. 通过第三份覆盖文件关闭在线构建和拉取，使用预载镜像。在安装目录执行以下命令。不要单独指定基础文件或执行通用教程中的 `--build`，此主机没有完整开发源码。

   ```sh
   cd /opt/pi-tenants/deploy/tenants
   docker compose --profile tunnel config --quiet
   docker compose --profile tunnel run --rm --no-deps frpc verify -c /etc/frp/client.toml
   docker compose up -d --no-build --pull never --wait
   docker compose ps -a
   docker compose exec -T admin node scripts/tenants.mjs status
   ```

6. 已验证管理 API 返回 200、网关 running、配置同步完成。主项目的 runtime、gateway、tls 是一次性检查，退出码 0 正常。实际工作区网关在第二个项目中。无用户时直接访问 30880 返回 421，关闭的自助服务返回 404。
7. 在独立临时项目使用相同镜像和带端口的 Host 测试。登录探测 200，缺少端口 421，未登录读取会话 401，登录、读取会话、退出均为 200。已清理测试项目和卷。未验证公网浏览器登录、真实模型或企业身份服务。

## 3. 现在可用的管理入口

首次开通账号请参阅[正式用户创建与首次登录操作手册](tenant-create-user.md)，其中包括密码交付、桌面连接和验收步骤。

**本机也运行 Pi 或 30883 已占用时**，在管理电脑的项目根目录执行 `node scripts/tenant-admin-tunnel.mjs`，打开输出的完整 `http://127.0.0.1:40883/#…` 链接。脚本还会使用本地 39883 作为 SSH 隧道端口。保持窗口开启，结束时按 Ctrl+C。无需再执行下面的命令。

若本机 30883 空闲，也可在管理电脑运行以下命令并保持终端开启。

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:30883:127.0.0.1:30883 liuhongtian@10.235.1.249
```

在另一个终端获取私有管理链接，复制到浏览器打开。链接含令牌，请勿转发或截图。管理容器重启后重新获取。

```sh
ssh liuhongtian@10.235.1.249 "cd /opt/pi-tenants/deploy/tenants && docker compose exec -T admin cat /tmp/admin-url"
```

在页面中新增第一个账号，例如 `liuhongtian`。妥善保存一次性显示的密码。管理服务会创建用户容器、卷和独立网桥，并更新路由。桌面端填写 `https://liuhongtian.pi.liuhongtian.com:8443`，登录后选择 `/workspace`。该账号仅为示例，本次没有自动创建。

## 4. 公网侧实际部署记录

### 4.1 服务器与网络

| 项目 | 现场配置 |
|---|---|
| 公网登录 | `ssh -p 22 liuhongtian@www.liuhongtian.com`。显式指定 22，避免本机 SSH 配置中的其他默认端口 |
| 主机 | `hcss-ecs-f0aa`，Ubuntu 26.04.1 LTS，Docker Compose v5.6.0，公网 IP `123.60.210.126`，网卡 IPv4 `192.168.4.82` |
| 系统 frps | v0.70.0，`/usr/local/bin/frps`，`/usr/local/etc/frps.toml`，systemd 服务 `frps`，已启用开机启动 |
| 云端工作目录 | `/opt/pi-edge/edge-kit`，Compose 项目 `pi-frp-edge`，服务 `edge`、`visitor` |
| 云端 HTTPS | `nginx:stable-alpine-slim`，仅发布 TCP 8443，保留原有 80 和 443。站点证书位于 `certs/fullchain.pem`、`certs/privkey.pem` |
| 云端 visitor | 与 edge 共享网络命名空间，回环 30880 对应工作区，30884 对应自助服务。使用 `192.168.4.82:7000` 连接同机 frps，证书校验名仍为 `www.liuhongtian.com` |
| 内网 provider | 使用 `www.liuhongtian.com:7000` 连接 frps。两端均为 frpc v0.72.1，均设置 `FRP_PRIVATE_CA=1` |
| 离线归档 | 云端 `/opt/pi-edge/edge.tar` 为 Nginx 和 frpc 镜像，`/opt/pi-edge/pi-frp-edge.tar.gz` 为无密钥模板。恢复时单独还原实际配置、证书和密钥 |

如果云服务器网卡地址改变，更新云端 `.env` 的 `FRP_SERVER_ADDR` 后重新创建 visitor。容器中的 127.0.0.1 指向容器自身。两端 `.env` 均为 0600，包含相同的 FRP token 和 STCP 密钥，禁止公开或直接复制内网的 COMPOSE_FILE 到云端。

### 4.2 已完成的变更

1. 核对现有 frps 监听端口并检查证书。原 7000 端口证书没有可验证的 DNS 名称，两个 Pi 专用客户端无法通过严格校验。
2. 在公网机 `/etc/pi-frps-tls/` 创建 Pi 隧道专用 CA 和 DNS SAN 为 `www.liuhongtian.com` 的服务端证书。原配置备份为 `frps.toml.before`。在原配置基础上新增下列 TLS 设置，保留原有认证、控制端口及业务代理。配置文件及新私钥均为 0600。

   ```toml
   [transport.tls]
   certFile = "/etc/pi-frps-tls/server.crt"
   keyFile = "/etc/pi-frps-tls/server.key"
   ```

3. 分发并校验 CA 公钥。公网副本位于 `/opt/pi-edge/edge-kit/trust/frps-ca.crt`，内网副本位于 `/opt/pi-tenants/deploy/tenants/frp/trust/frps-ca.crt`。文件 SHA-256 为 `07283480d402577cb3f8c712450774695d8036c5e525cd69255ec009d7b20f8f`。仅 Pi 客户端使用这份信任配置，未修改系统信任库。
4. 验证 frps 配置，执行一次受控重启。重启后原有 39 个监听端口均已恢复，包括 80、443。对比记录为 `/etc/pi-frps-tls/listeners.before` 和 `listeners.after`。未逐一验证其他业务的应用层功能。内网系统 frpc 未重启。
5. 将云端包和镜像经 SSH 上传并校验，导入镜像，配置 Nginx、visitor、临时站点证书。启动云端 Compose。内网启用 Pi 专用 frpc 并写入 `COMPOSE_PROFILES=tunnel`。两个访问端和两个 STCP 代理均已注册成功。
6. 在真实工作区项目创建临时测试容器，通过指定的公网 IP 访问 8443，保留实际子域名的 SNI、Host 和 Origin，测试进程单独校验临时证书。登录探测 200、匿名会话请求 401、登录 200、读取会话 200、退出 200。未知用户 421，关闭的自助入口 404。测试后已恢复正式路由，移除临时用户容器、网络及其两个测试卷。正式账号数为 0。

### 4.3 两端检查命令

公网服务器：

```sh
cd /opt/pi-edge/edge-kit
sudo systemctl is-active frps
sudo /usr/local/bin/frps verify -c /usr/local/etc/frps.toml
docker compose config --quiet
docker compose ps
docker compose exec -T edge nginx -t
docker compose logs --tail 30 visitor
```

内网服务器：

```sh
cd /opt/pi-tenants/deploy/tenants
openssl s_client -connect www.liuhongtian.com:7000 -servername www.liuhongtian.com \
  -verify_hostname www.liuhongtian.com -CAfile frp/trust/frps-ca.crt -verify_return_error -brief </dev/null
docker compose ps
docker compose logs --tail 30 frpc
docker compose exec -T admin node scripts/tenants.mjs status
```

## 5. 正式使用前的检查与待办

### 5.1 DNS 泛解析已验证

2026-12-23 21:59（北京时间）复核时，`dns19.hichina.com` 和 `dns20.hichina.com` 两台权威服务器均将 `liuhongtian.pi.liuhongtian.com`、`accounts.pi.liuhongtian.com` 及随机测试子域名解析到 `123.60.210.126`，TTL 为 600 秒。已有的 `*.pi` A 记录无需重复添加。

内网主机本地解析返回 198.18.0.x 地址。早期联调时未指定 IP，仅为该次请求显式信任临时站点证书，通过正常域名访问 8443，未创建的用户返回 421，自助服务关闭时返回 404，符合当前配置。可用以下命令复核公网解析。

```sh
dig +short liuhongtian.pi.liuhongtian.com A
dig +short accounts.pi.liuhongtian.com A
dig @dns19.hichina.com +short "check-$(date +%s).pi.liuhongtian.com" A
```

### 5.2 公网 HTTPS 与自动续期（已完成）

2026-12-23 已将 8443 的临时证书替换为 **Let’s Encrypt YE1** 签发的 `*.pi.liuhongtian.com` 通配符证书，首次签发的证书于 **2027-03-23 13:34:13 UTC** 到期。仅覆盖一层用户子域名及 accounts 子域名，不覆盖裸域名。使用 [DNS-01](https://letsencrypt.org/docs/challenge-types/) 验证，无需调整 80、443 或重启 frps。两台权威 DNS 上的临时验证 TXT 记录已清理。

从桌面电脑使用 Node.js、从内网服务器使用 curl 和 OpenSSL 均已验证正常域名和默认证书链，无需导入证书、指定 IP 或跳过校验。未创建的 liuhongtian 用户返回 421，关闭的 accounts 自助入口返回 404，均为预期结果。旧文件 `/opt/pi-tenants/pi-edge-test.pem` 不再使用。

| 公网主机路径 | 作用 |
|---|---|
| `/etc/pi-edge/acme.env` | root 专用 0600 配置，含阿里云 RAM 凭据、注册邮箱、域名、CA、DNS 插件及密钥类型 |
| `/usr/local/lib/pi-edge-acme/` | [acme.sh 3.1.8](https://github.com/acmesh-official/acme.sh/releases/tag/3.1.8)，独立安装，无其他站点的定时任务 |
| `/usr/local/sbin/pi-edge-acme` | 读取配置、串行执行注册、签发、安装及日常检查。固定使用 letsencrypt、dns_ali 和 ec-384。客户端默认拒绝旧模板中的 ec-256，实际配置已同步改为 ec-384 |
| `/var/lib/pi-edge-acme/` | 账户、DNS 插件缓存、ACME 证书状态和最近一次运行日志 `last.log`，仅限 root。该目录和配置文件都应加密备份，勿公开日志或凭据 |
| `/var/lib/pi-edge-acme/staged/` | acme.sh 通过 `--install-cert` 写入完整链和私钥，已保存部署钩子 |
| `/usr/local/sbin/pi-edge-deploy` | 校验证书和私钥匹配、有效期、主机名及信任链，备份、替换文件，执行 Nginx 配置检查和平滑重载，再核对实际返回的证书。发布失败时尝试恢复上一版 |
| `/opt/pi-edge/edge-kit/certs/` | 运行中的 Nginx 读取 `fullchain.pem`、`privkey.pem`，不要手工覆盖或挂载 ACME 工作目录 |
| `/var/lib/pi-edge-acme/backup/` | 每次替换前的证书及私钥备份。首次备份 `20261223T143301Z-a6utjozz` 是旧自签名证书，不能用作公网可信证书 |
| `/etc/systemd/system/pi-edge-acme.{timer,service}` | 每天北京时间 03:15 起随机延迟最多 45 分钟检查一次，错过后补跑。无需再加 cron |

已成功执行注册、首次签发、安装及 systemd 检查。首次签发后 acme.sh 记录的下次计划续期时间为 2027-02-21 23:45:31 UTC，实际以当时的 ACME 计划和计时器为准。手动检查已通过，尚未到第一次实际续期日期。证书未变且在线验证通过时不重载 Nginx。

在公网主机执行以下命令检查定时器、最近结果和实际证书。无需强制重新签发。

```sh
sudo systemctl list-timers --all pi-edge-acme.timer
sudo systemctl start pi-edge-acme.service
sudo systemctl show pi-edge-acme.service -p Result -p ExecMainStatus
sudo journalctl -u pi-edge-acme.service -n 20 --no-pager
openssl s_client -connect 127.0.0.1:8443 -servername accounts.pi.liuhongtian.com \
  -verify_hostname accounts.pi.liuhongtian.com -verify_return_error -brief </dev/null
openssl x509 -in /opt/pi-edge/edge-kit/certs/fullchain.pem -noout -issuer -dates -ext subjectAltName
```

若定时检查失败，先检查 RAM 凭据、DNS API 权限、域名解析和 edge 容器状态。仅在签发已成功、安装需重新执行时运行 `sudo /usr/local/sbin/pi-edge-acme install`。轮换 RAM 密钥时更新受保护配置，确认旧密钥失效，并注意插件还会缓存凭据。建议另外配置证书到期和 systemd 失败告警。**这套自动化仅维护 8443 站点证书，不会更新 7000 的 frps 私有证书。**

### 5.3 创建账号和外部验收

按第 3 节创建正式账号，在外部网络执行以下命令，替换成已启用的实际用户名。避免使用 `-k` 或固定 IP，以便同时验证 DNS 和证书。

```sh
curl -i https://liuhongtian.pi.liuhongtian.com:8443/api/web-auth
```

应返回 200 和 `{"enabled":true,"authenticated":false}`。在 Pi Agent Desktop 中输入相同域名及端口，不带 API 路径，测试登录、模型对话、流式输出、文件传输和终端。当前没有接入真实模型。公网访问已从内网出口验证，其他来源仍受云安全组和网络策略约束。

## 6. 证书维护、排错和回退

- frps 证书 `/etc/pi-frps-tls/server.crt` 于 **2028-12-22 13:46:26 UTC** 到期，专用 CA 于 2036-12-20 到期。未自动续签。建议至少提前 30 天安排维护，保护并离线备份 CA 私钥。续签应保持 SAN、校验名与链一致，使用相同 CA 时客户端无需更新信任文件。变更 CA 则必须同步两端公钥。frps 重启会短暂中断其他业务。
- 遇到 421 先检查用户是否启用、端口和 Host 是否一致。遇到 502 依次检查公网 visitor、内网 frpc、frps 和工作区容器。证书错误需区分站点 8443 和隧道 7000。
- 仅下线 Pi 公网入口时，在公网 `/opt/pi-edge/edge-kit` 运行 `docker compose down`，在内网安装目录运行 `docker compose stop frpc`。需要持续停用时同步移除内网 `.env` 的 `COMPOSE_PROFILES=tunnel`。不必停止共享 frps。
- 仅在新 frps 配置导致既有业务故障时考虑回退。先备份当前配置，核对初始快照后是否有其他业务修改，再在维护窗口执行以下命令。恢复原证书行为会使 Pi 专用隧道校验失败。

```sh
sudo /usr/local/bin/frps verify -c /etc/pi-frps-tls/frps.toml.before &&
sudo install -m 600 /etc/pi-frps-tls/frps.toml.before /usr/local/etc/frps.toml &&
sudo systemctl restart frps
sudo systemctl is-active frps
```

## 7. 日常运维与安全

- 日常检查在 `/opt/pi-tenants/deploy/tenants` 执行 `docker compose ps -a`、`docker compose logs --tail 50 admin` 和 `docker compose exec -T admin node scripts/tenants.mjs status`。查看完整配置可能泄露密钥，请使用 `config --quiet`。不要公开包含敏感字段的日志。
- 维护前先停止任务。正常停机用 `docker compose --profile tunnel down`，再按当前启用的 profile 启动。不要使用 `down -v`。更新前加密备份内网 `.env`、状态卷、全部用户 home 和工作区卷、企业配置及证书。恢复时保留工作区项目 ID。镜像包和配置包都不含业务数据。
- 升级时从新源码重新构建、校验并传输镜像，保留旧版标签。更新三个 `:local` 标签后在维护窗口重建管理容器并检查工作区项目同步结果。不要在同一 Docker 主机上让多套部署共用这些可变标签。
- 原系统 `/usr/local/etc/frpc.toml` 检查时权限为 0664，含认证信息。请核查本机其他账号的读取权限，在确认原服务运行身份后收紧权限，必要时协调轮换 token。本次未修改该文件。
- 管理服务可控制 Docker，管理链接仅供管理员使用。工作区能执行终端命令，独立网桥不能默认阻断内网访问。正式开放前先做 VLAN 或出站访问限制，默认保持自助注册关闭，限制可信用户范围。不要开放 30880、30883、30884、30885、8080、8081、30141 或 Docker API。
- 其他说明见 [FRP 方案](tenant-frp.md)、[多用户部署](tenant-deployment.md) 和 [企业管理](tenant-enterprise.md)。

## 8. 2026-12-26 单窗口工作区升级

### 版本与变更

- 本地从 `remote-workspace` 工作树构建，基线 `28d88d64` 加当时未提交的单窗口改造。Windows 使用 `npm run desktop:build -- --bundles nsis`，版本沿用 0.9.4。安装包 `Pi Agent_0.9.4_x64-setup.exe` 为本地未签名构建，大小 53,512,478 字节，SHA-256 为 `4814DD40BCC2F05E54D2C99D8D76E6D81FF60460D9DD9F6719F12E6B742ABCFB`。
- 在 Windows 上通过 Docker 构建 Linux 应用、管理服务及网关，传输后校验 SHA-256。与上一版的 package.json 和 package-lock.json 校验值一致。NUC6 复用 `pi-tenant-runtime:preferences-20261224` 的 Node、运行依赖和五个默认扩展，替换完整的应用构建目录。新版运行镜像校验过五个扩展及 CLI。应用 BUILD_ID 为 `7vD7UkFL77no4a0Dys1UZ`。
- 部署目录 `/opt/pi-tenants/deploy/tenants`。升级前检查三个账号，运行中任务、等待输入、子代理及终端均为 0。停止 admin 后备份，切换 runtime、admin、gateway 三个镜像的 local 标签，再执行 `docker compose up -d --no-build --pull never --wait`。管理服务自动重建三个实例，继续挂载原有卷。frpc 保持运行，公网服务器和证书未变更。管理链接可能随重建更新，请按第 3 节重新获取。
- 正式环境仍为普通密码模式。三个账号的公网 HTTPS 登录、偏好、常用语、背景、跨账号拒绝及退出验证通过。Windows 打包服务配合无头 Edge 和模拟 Tauri 桥接验证了本地与远程切换。使用本人账号完成远程终端事件流、续租、上传下载内容比对，已清理测试文件。两个独立浏览器环境读取的偏好、常用语和背景一致。未改写正式用户偏好，未调用付费模型。
- 使用相同镜像在独立临时 Compose 项目运行 `e2e/tenant-enterprise.mjs`。模拟 IdP 和模型服务，设备授权、共享 Skills 和 MCP、模型请求成功及超额 429、注销后拒绝均通过。测试项目和临时卷已清理，不代表接入了正式企业 IdP。

### 备份和回退

更新包留在 NUC6 的 `/opt/pi-tenants/unified-20261226/`。其中 `state.tar.gz.gpg` 是此次停机期间加密的部署配置、状态卷和三个用户的六个数据卷。已成功解密并列出归档目录，未做恢复演练。密钥位于 `/root/pi-tenants-unified-20261226.key`，归档与密钥权限均为 0600。请将密钥与备份分开保管并在异机留存副本。

以下回退会中断全部实例。先确认无活动任务及终端，备份当前状态，逐个检查目标标签仍在。此过程不覆盖用户卷。

```bash
cd /opt/pi-tenants/deploy/tenants
set -e
for service in runtime admin gateway; do
  docker image inspect "pi-tenant-$service:pre-unified-20261226" >/dev/null
done
docker compose stop admin
for service in runtime admin gateway; do
  docker tag "pi-tenant-$service:pre-unified-20261226" "pi-tenant-$service:local"
done
docker compose up -d --no-build --pull never --wait
docker compose exec -T admin node scripts/tenants.mjs status
```

如需重新切回本次版本，将命令中的 `pre-unified-20261226` 换为 `unified-20261226`。回退后应再次检查公网登录和三个用户实例的健康状态。
