#!/bin/sh
# 证书由 acme.sh 容器（docker-compose.yml 的 acme 服务）在首次签发 / 每次续期后写入 /etc/nginx/certs。
# nginx 不会自动重新加载证书文件，这里后台每小时比对一次 fullchain.pem 的修改时间，有变化就 reload。
# 本地开发（HTTP、无证书）时文件不存在，循环空转，不影响启动。
cert=/etc/nginx/certs/fullchain.pem
(
    last=""
    while true; do
        cur=$(stat -c %Y "$cert" 2>/dev/null || echo "")
        if [ -n "$cur" ] && [ "$cur" != "$last" ]; then
            [ -n "$last" ] && nginx -s reload
            last="$cur"
        fi
        sleep 3600
    done
) &
