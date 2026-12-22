# 在一台服务器上部署多个 Pi 工作区

适合由同一组织管理的 Linux Docker 主机。管理员在主机上维护账号，每个账号对应一个固定子域名、一个 Pi Web 容器、一个私有桥接网络、两个持久卷。网关根据域名选择实例，实例使用 Pi Web 原有的密码认证、限流和会话校验。没有开放注册或共享管理员密码。

## 首次部署

准备 Node.js 22.19+、Docker Engine、Docker Compose v2 或更新版本。使用 Docker 自动分配的 IPv4 网桥，保留默认首个可用地址作为宿主网关。在独立部署目录检出本分支，在仓库根目录运行下列命令。镜像构建在 Docker 内进行。

```sh
docker build -t pi-tenant-runtime:local .
docker build -t pi-tenant-gateway:local deploy/tenants/gateway
npm run tenants -- init pi.example.com
npm run tenants -- add alice
npm run tenants -- add bob
npm run tenants -- check
npm run tenants -- apply
npm run tenants -- status
```

`init` 只执行一次。每次 `add` 会输出该用户的 HTTPS 地址和随机密码，请通过安全渠道交付，避免将终端输出写入共享日志。管理员文件 `~/.pi-tenant-data/accounts.json` 含明文实例密码和 Compose 项目 ID，限制为部署账号可读，并与数据卷一起加密备份。Docker 管理员和实例内的进程能读取该实例的环境变量。不要复用个人密码或将组织级密钥放入运行环境。

将 `*.pi.example.com` 指向主机上的 HTTPS 入口，配置受信任的通配符证书。只有网关向主机回环地址发布端口。以下示例适用于主机上的 Nginx，替换域名和证书路径。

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
```

Docker 测试使用随机项目和临时卷，退出时仅清理测试项目。默认使用 Alpine 测试服务，带 `--pi` 使用预先构建的 `pi-tenant-runtime:local` 镜像并检查真实登录、跨用户会话拒绝和旧凭证失效。上线前还需从桌面端通过实际 HTTPS 入口验证两位用户的会话、同名文件和流式回复。
