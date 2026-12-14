#!/bin/sh
# Container Apps starts the server as root only to give /data to bun, then drops privileges before running it.
set -eu
if [ "$(id -u)" = "0" ]; then
  mkdir -p /data
  chown bun:bun /data
  exec setpriv --reuid=bun --regid=bun --init-groups -- "$@"
fi
exec "$@"
