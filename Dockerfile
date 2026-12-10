# Footing: the server (API + web), the CLI it runs on a schedule, and Litestream (ADR-0003, ADR-0021).
# Build: docker build -t footing .
# Run:   docker run -p 8080:8080 -e NODE_ENV=development -e FOOTING_IDENTITY__KIND=dev -v <dir>:/data \
#          -v <config dir>:/etc/footing -e FOOTING_CONFIG=/etc/footing/footing.config.yaml footing
FROM litestream/litestream:0.3.13 AS litestream

FROM oven/bun:1.4.4 AS build
WORKDIR /app
COPY . .
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.4
# git: assess collects repo content from a shallow clone (ADR-0019).
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=litestream /usr/local/bin/litestream /usr/local/bin/litestream
WORKDIR /app
# No config in the image: the deploy mounts the deployment's config file and sets FOOTING_CONFIG (docs/deploy.md#the-config).
ENV NODE_ENV=production
COPY --from=build /app ./
# The exec bit: a build context sent from Windows (`bun scripts/deploy.ts --build local` there) has no file modes.
RUN chmod 755 /app/deploy/entrypoint.sh && mkdir -p /data && chown bun:bun /data
EXPOSE 8080
# Starts as root only to give /data (a fresh EmptyDir) to the bun user, then runs the command as bun.
ENTRYPOINT ["/app/deploy/entrypoint.sh"]
CMD ["bun", "apps/server/src/main.ts"]
