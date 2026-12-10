#!/bin/sh
# Container Apps can't choose the user per container, and a volume can come up owned by root. Every container of
# the app (the restore, the server, the Litestream sidecar) starts here: give /data to bun, then run as bun.
set -eu
if [ "$(id -u)" = "0" ]; then
  mkdir -p /data
  chown bun:bun /data
  exec setpriv --reuid=bun --regid=bun --init-groups -- "$@"
fi
exec "$@"
