FROM oven/bun:1.3.12-debian
USER root
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl git jq nodejs nsis openssl poppler-utils qrencode ripgrep \
    tesseract-ocr-eng tesseract-ocr tini unzip util-linux && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/mars/current
COPY . .
RUN test "$(dpkg --print-architecture)" = amd64 && bun install --frozen-lockfile --ignore-scripts && \
    mkdir -p /opt/mars/bin /etc/mars && install -d -m 0700 /run/mars-private && \
    ln -s "$(command -v bun)" /opt/mars/bin/bun && ln -s /etc/mars/downloads downloads && \
    install -m 0755 deploy/enroll.sh /usr/local/bin/mars-enroll
EXPOSE 8443
VOLUME ["/etc/mars", "/var/lib"]
HEALTHCHECK --interval=30s --start-period=5m --timeout=5s CMD test -f /run/mars-ready && curl -fsS --cacert /etc/mars/tls/ca.crt --connect-to "$MARS_ADDRESS:8443:127.0.0.1:8443" "https://$MARS_ADDRESS:8443/v1/health" || exit 1
ENTRYPOINT ["/usr/bin/tini","-g","--","flock","--no-fork","--nonblock","/etc/mars/container.lock","bash","deploy/container.sh"]
