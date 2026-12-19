# Self-hosted relay

[Browser access](/en/guide/remote-access) and [session sharing](/en/guide/session-share) require a relay. [Remote nodes](/en/guide/remote-node) can use the same relay or connect directly over a LAN.

The relay needs an HTTPS address reachable from all participating devices. The desktop connects outbound over WebSocket, so its router needs no inbound port forwarding.

<DocImage src="/media/diagrams/relay.en.png" alt="Computers, nodes and phones connect to the relay through a reverse proxy" width="2285" height="945" />

## Run with Docker Compose

For a new deployment, start in the repository root. Keep an existing `.env` file if you already have one.

```bash
cd relay
cp .env.example .env
```

Set `HOST_TOKEN` in `.env`. You can run `openssl rand -hex 24` and paste the resulting value after the equals sign. Start the service from the `relay` directory.

```bash
docker compose up -d --build
docker compose ps
```

Check that the service is running. The default Compose file maps port 8080 in the container to `127.0.0.1:7085` on the host.

## Configure HTTPS and WebSocket

Use Nginx or Caddy to serve HTTPS and proxy WebSocket connections. Browser access needs a secure context for Web Crypto. This Nginx example assumes the proxy runs on the Compose host. Add it to an HTTPS server block with a valid certificate.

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

## Run directly with Node.js

With Node.js 20 or later, set `HOST_TOKEN` in the service environment, then run these commands from the repository root.

```bash
cd relay
npm ci --omit=dev
HOST=127.0.0.1 PORT=8080 node server.js
```

Change the proxy upstream to `127.0.0.1:8080`. When running Node directly, manage the process and its environment separately.

## Connect Nexterm

Under **Settings → Remote Access**, enter the public HTTPS address and the matching host token, then save. Enable remote access and scan the QR code with your phone. Check that the browser lists your open tabs. If the page loads but the connection never becomes ready, check the token, upstream port and WebSocket settings.

## Environment variables

| Name | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8080` | HTTP port |
| `HOST` | `0.0.0.0` | Listening address |
| `HOST_TOKEN` | Empty | Restricts registration of hosts and nodes |
| `STORE_DIR` | Empty | Optional plugin store. Compose uses `/app/store` |
| `DATA_DIR` | `./data` | Stores the node registry in `nodes.json` |
| `TRUST_PROXY` | Empty | Compose uses `1` to derive client addresses for rate limits from the trusted proxy |
