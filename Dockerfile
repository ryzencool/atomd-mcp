# The program on a server of one's own: what Cloudflare would run, under
# workerd, Cloudflare's own runtime (docker/config.capnp).
FROM node:24-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN docker/bundle.sh /app && cp node_modules/@cloudflare/workerd-linux-*/bin/workerd /workerd

FROM debian:bookworm-slim
# workerd doesn't start without the certificates it checks https with.
RUN --mount=type=tmpfs,target=/var/lib/apt/lists --mount=type=tmpfs,target=/var/cache/apt \
    apt-get update && apt-get install -y --no-install-recommends ca-certificates
RUN useradd --system --uid 10001 --home-dir /nonexistent --shell /usr/sbin/nologin atomd \
    && mkdir /data && chown atomd /data
COPY --from=build /workerd /usr/local/bin/workerd
COPY --from=build /app /app
COPY LICENSE /usr/share/doc/atomd-mcp/LICENSE
LABEL org.opencontainers.image.title="atomd-mcp" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
USER atomd
EXPOSE 8787
VOLUME /data
ENTRYPOINT ["workerd", "serve", "/app/config.capnp"]
