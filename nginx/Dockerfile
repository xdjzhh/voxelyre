FROM nginx:1.27-alpine

# Build the upstream pools from ASR_BACKENDS, REALTIME_BACKENDS,
# LANGUAGERESOURCE_BACKENDS and AUTH_BACKENDS at startup.
# This keeps the list of server IPs outside the image and makes adding a node a
# configuration-only change.
COPY docker/generate-upstreams.sh /docker-entrypoint.d/40-generate-upstreams.sh
# Select the site config (default.conf = HTTPS, dev-http.conf = HTTP) from the runtime variable NGINX_SITE_CONF.
COPY docker/45-select-site.sh /docker-entrypoint.d/45-select-site.sh
# Watch the certificate renewed by the acme.sh container and reload nginx.
COPY docker/50-cert-watcher.sh /docker-entrypoint.d/50-cert-watcher.sh
RUN chmod +x /docker-entrypoint.d/40-generate-upstreams.sh /docker-entrypoint.d/45-select-site.sh /docker-entrypoint.d/50-cert-watcher.sh
