#!/bin/sh
# 按运行时变量 NGINX_SITE_CONF 选择站点配置，复制为 nginx 实际加载的 conf.d/default.conf（覆盖镜像自带的欢迎页配置）。
# 不在 docker-compose.yml 里用 ${NGINX_SITE_CONF} 插值选文件的原因：compose 插值只认项目目录的 .env，
# .env.production / .env.local 覆盖不了；而容器运行时环境变量是三层 env_file 合并后的结果，后加载者优先。
#   留空 或 *default.conf = 生产 HTTPS（需要 /etc/nginx/certs 里已有证书，否则 nginx 起不来）
#   *dev-http.conf          = 纯 HTTP（本地开发，或证书未就绪时排障）
set -eu
case "${NGINX_SITE_CONF:-}" in
    ""|*default.conf) src=/etc/nginx/sites/default.conf ;;
    *dev-http.conf) src=/etc/nginx/sites/dev-http.conf ;;
    *)
        echo "45-select-site.sh: 无法识别 NGINX_SITE_CONF=${NGINX_SITE_CONF}（留空 = default.conf，或 ./conf.d/dev-http.conf）" >&2
        exit 1
        ;;
esac
cp "$src" /etc/nginx/conf.d/default.conf
echo "45-select-site.sh: NGINX_SITE_CONF=${NGINX_SITE_CONF:-<空>} -> $(basename "$src")"
