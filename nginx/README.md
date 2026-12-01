# Nginx 网关

这个项目为 `ASR_GOLANG`、`realtime_talk_golang` 和 `LanguageResources` 提供统一入口，并把每个服务的请求分发到多台服务器。所有上游池都使用最少连接数策略，将新连接分配给当前活动连接数最少的后端节点。

## 路由

| 网关地址 | 后端服务 | 转发后的路径 |
| --- | --- | --- |
| `ws://<网关>/asr/ws` | `ASR_GOLANG` | `/ws` |
| `ws://<网关>/realtime/ws` | `realtime_talk_golang` | `/ws` |
| `http://<网关>/languageResource/api/dict/word?q=hello` | `LanguageResources` | `/api/dict/word` |
| `http://<网关>/health` | Nginx | 网关自身健康检查 |

Nginx 会转发 `Upgrade`、`X-Real-IP` 和 `X-Forwarded-For` 请求头，并为长连接关闭响应缓冲、延长读写超时。

## 部署

```powershell
cd nginx
# 编辑 .env，填写各台服务器的内网 IP 和服务端口
docker compose up -d --build
docker compose ps
docker compose logs -f nginx
```

仓库直接使用 `nginx/.env`。这个文件已按本机 Docker 验证场景填写为
`host.docker.internal`，因为 Nginx 运行在容器中，而 ASR 和 realtime 的
Compose 服务通过宿主机端口 `8765` 和 `8780` 发布。

`.env` 中的地址使用逗号分隔，格式是 `host:port`，例如：

```dotenv
ASR_BACKENDS=10.0.0.11:8765,10.0.0.12:8765,10.0.0.13:8765
REALTIME_BACKENDS=10.0.0.11:8780,10.0.0.12:8780,10.0.0.13:8780
LANGUAGERESOURCE_BACKENDS=10.0.0.11:8080,10.0.0.12:8080,10.0.0.13:8080
```

地址应该根据 Nginx 的运行位置填写。

- Nginx 直接运行在宿主机时，后端运行在同一台宿主机上，可以使用 `127.0.0.1:8765` 和 `127.0.0.1:8780`。
- Nginx 在 Docker 中、后端通过宿主机端口发布时，Windows Docker Desktop 使用 `host.docker.internal`，本项目的 `.env` 已采用这个配置。
- Nginx 与后端加入同一个 Docker 网络时，使用 Compose 服务名，例如 `asr:8765` 和 `realtime-talk:8780`。
- 多服务器部署时，填写各台服务器的内网 IP，例如 `10.0.0.11:8765,10.0.0.12:8765`。

后端服务器需要允许 Nginx 所在机器访问 `8765`、`8780` 和 `8080`。新增或移除节点时修改 `.env`，然后执行：

```powershell
docker compose up -d --build
```

启动脚本会在容器启动时生成 upstream 配置，并拒绝空列表或格式非法的后端地址。Nginx 的被动故障检测使用 `max_fails=3` 和 `fail_timeout=10s`。WebSocket 已建立后，Nginx 不会把连接迁移到其他节点。客户端重连时会根据当时各节点的活动连接数重新选择节点。

## 客户端地址

ASR 远程模式的地址设置为 `ws://<网关>/asr/ws`。实时对话地址使用 `ws://<网关>/realtime/ws`。如果通过 HTTPS 对外提供服务，应在网关前配置 TLS，客户端地址改为 `wss://`。
