# 自建中继

[浏览器远程访问](/guide/remote-access)和[会话分享](/guide/session-share)都需要中继。[远程节点](/guide/remote-node)可以复用同一个中继，也可以在局域网内直连。

中继要有各方都能访问的 HTTPS 地址。运行 Nexterm 的电脑主动向中继建立 WebSocket 连接，家里或办公室的路由器不用额外开放入站端口。

<DocImage src="/media/diagrams/relay.zh.png" alt="电脑、手机和远程节点都通过反向代理连接中继" width="2285" height="945" />

## 使用 Docker Compose

首次部署时，在仓库根目录执行以下命令。如果已经有 `.env` 文件，请保留现有文件。

```bash
cd relay
cp .env.example .env
```

在 `.env` 中设置 `HOST_TOKEN`。可以运行 `openssl rand -hex 24` 生成随机值，把生成的值填在等号后面。然后在 `relay` 目录启动服务。

```bash
docker compose up -d --build
docker compose ps
```

确认服务正在运行。默认配置将容器的 8080 端口映射到宿主机的 `127.0.0.1:7085`。

## 配置 HTTPS 和 WebSocket

使用 Nginx 或 Caddy 提供 HTTPS，并转发 WebSocket。浏览器远程访问需要安全上下文才能使用 Web Crypto。下面的 Nginx 片段适用于反向代理和 Compose 运行在同一台主机的情况，放在已经配置好证书的 `server` 中。

```nginx
location / {
    proxy_pass http://127.0.0.1:7085;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 120s;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

## 不使用 Docker

也可以直接用 Node.js 20 或更高版本启动中继。先在运行服务的环境中设置 `HOST_TOKEN`，然后从仓库根目录执行以下命令。

```bash
cd relay
npm ci --omit=dev
HOST=127.0.0.1 PORT=8080 node server.js
```

此时反向代理的上游地址应改为 `127.0.0.1:8080`。直接运行 Node.js 时，需自行管理进程和环境变量。

## 连接 Nexterm

打开 **设置 → 远程访问**，填写中继的 HTTPS 地址和对应的主机令牌，按「保存」。开启远程访问后，用自己的手机扫码，确认能看到电脑上的标签页。若网页能打开但连接一直未就绪，先核对主机令牌、上游端口和 WebSocket 转发设置。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8080` | 服务监听端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `HOST_TOKEN` | 空 | 主机令牌。建议设置，防止他人借用你的中继注册主机或节点。 |
| `STORE_DIR` | 空（compose 中为 `/app/store`） | 公开插件商店静态目录，不设置时 `/store/` 返回 404。 |
| `DATA_DIR` | `./data` | 远程节点 ID 登记表 `nodes.json` 存放目录。 |
| `TRUST_PROXY` | 空（compose 中为 `1`） | 设为 `1` 时按 `X-Forwarded-For` 最后一项识别来源 IP，用于限速。 |
