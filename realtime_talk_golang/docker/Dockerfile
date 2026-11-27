# realtime-talk：纯 Go 的 DashScope/Qwen 实时对话代理，无 CGO、无 worker、无 GPU。
# 二进制在宿主交叉编译（CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -o docker/realtime-talk-golang-linux .），
# 镜像只负责提供 ca-certificates（出站 WSS 到 DashScope 需要）。
FROM alpine:3.20

# China mirror for apk speed
RUN sed -i 's/dl-cdn.alpinelinux.org/mirrors.ustc.edu.cn/g' /etc/apk/repositories \
    && apk add --no-cache ca-certificates tzdata

COPY docker/realtime-talk-golang-linux /app/realtime-talk
ENTRYPOINT ["/app/realtime-talk"]
