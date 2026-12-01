FROM nginx:1.27-alpine

# Build the upstream pools from ASR_BACKENDS, REALTIME_BACKENDS and
# LANGUAGERESOURCE_BACKENDS at startup.
# This keeps the list of server IPs outside the image and makes adding a node a
# configuration-only change.
COPY docker/generate-upstreams.sh /docker-entrypoint.d/40-generate-upstreams.sh
RUN chmod +x /docker-entrypoint.d/40-generate-upstreams.sh
