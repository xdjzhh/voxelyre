#!/bin/sh
# 在 acme 容器内执行（docker compose exec acme sh /issue.sh）：
# 用阿里云 DNS API 做 DNS-01 验证签发证书，并安装到 /certs 供 nginx 使用。
# 依赖 .env：Ali_Key / Ali_Secret（RAM 子用户，AliyunDNSFullAccess）、
#   CERT_PRIMARY_DOMAIN（如 voxelyre.com）、CERT_EXTRA_DOMAINS（可选，空格分隔，如 "*.voxelyre.com"）。
# 只需执行一次；之后 acme.sh 容器内的 cron 每天检查、约 60 天自动续期并重新写入 /certs。
set -eu
set -f

primary="${CERT_PRIMARY_DOMAIN:?CERT_PRIMARY_DOMAIN is required}"
issue_args="--issue --dns dns_ali -d ${primary} --keylength ec-256 --server letsencrypt"
for d in ${CERT_EXTRA_DOMAINS:-}; do
    issue_args="${issue_args} -d ${d}"
done

# shellcheck disable=SC2086
acme.sh ${issue_args}
acme.sh --install-cert -d "${primary}" --ecc \
    --fullchain-file /certs/fullchain.pem \
    --key-file /certs/privkey.pem
