# Footing server and its scheduled CLI; the server owns the SQLite writer and the Litestream handoff.
# Build: docker build -t footing .
# Run:   docker run -p 8080:8080 -e NODE_ENV=development -e FOOTING_IDENTITY__KIND=dev -v <dir>:/data \
#          -v <config dir>:/etc/footing -e FOOTING_CONFIG=/etc/footing/footing.config.yaml footing
FROM debian:bookworm-slim AS litestream
ARG LITESTREAM_VERSION=0.5.18
ARG LITESTREAM_SHA256=d3687b9fd0f2e9426bbd3da828429ff3f1dfc5c9b74d54fdf028e4ee510e7dea
ARG LITESTREAM_VFS_SHA256=a187cbbfa786d689e74a32b19ccf3342c50f5d1ed03bcc2933192ce2f15a6549
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/litestream
RUN base=https://github.com/benbjohnson/litestream/releases/download/v${LITESTREAM_VERSION} \
  && curl -fsSL -o program.tar.gz ${base}/litestream-${LITESTREAM_VERSION}-linux-x86_64.tar.gz \
  && curl -fsSL -o vfs.tar.gz ${base}/litestream-vfs-v${LITESTREAM_VERSION}-linux-amd64.tar.gz \
  && echo "${LITESTREAM_SHA256}  program.tar.gz" | sha256sum -c - \
  && echo "${LITESTREAM_VFS_SHA256}  vfs.tar.gz" | sha256sum -c - \
  && tar xzf program.tar.gz litestream \
  && tar xzf vfs.tar.gz litestream.so \
  && rm program.tar.gz vfs.tar.gz
ARG LITESTREAM_V3_VERSION=0.3.13
ARG LITESTREAM_V3_SHA256=eb75a3de5cab03875cdae9f5f539e6aedadd66607003d9b1e7a9077948818ba0
RUN curl -fsSL -o legacy.tar.gz https://github.com/benbjohnson/litestream/releases/download/v${LITESTREAM_V3_VERSION}/litestream-v${LITESTREAM_V3_VERSION}-linux-amd64.tar.gz \
  && echo "${LITESTREAM_V3_SHA256}  legacy.tar.gz" | sha256sum -c - \
  && mkdir -p /opt/litestream-0.3 \
  && tar xzf legacy.tar.gz -C /opt/litestream-0.3 litestream \
  && chmod 755 /opt/litestream-0.3/litestream \
  && rm legacy.tar.gz

FROM oven/bun:1.4.5 AS build
WORKDIR /app
COPY . .
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.5
# git: assess collects repo content from a shallow clone (ADR-0019).
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=litestream /opt/litestream /opt/litestream
COPY --from=litestream /opt/litestream-0.3 /opt/litestream-0.3
WORKDIR /app
# No config in the image: the deploy mounts the deployment's config file and sets FOOTING_CONFIG (docs/deploy.md#the-config).
ENV NODE_ENV=production PATH=/opt/litestream:$PATH LITESTREAM_VFS=/opt/litestream/litestream.so LITESTREAM_V3_BIN=/opt/litestream-0.3/litestream
COPY --from=build /app ./
# The exec bit: a build context sent from Windows (`bun scripts/deploy.ts --build local` there) has no file modes.
RUN chmod 755 /app/deploy/entrypoint.sh && mkdir -p /data && chown bun:bun /data
EXPOSE 8080
# Starts as root only to give /data (a fresh EmptyDir) to the bun user, then runs the command as bun.
ENTRYPOINT ["/app/deploy/entrypoint.sh"]
CMD ["bun", "apps/server/src/main.ts"]
