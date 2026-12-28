#!/bin/sh
# Deploys the hosted LIKYLY MCP (mcp.likyly.com) on LIKYLY's application server (an SSH host of
# ~/.ssh/config, "likyly-app-1" by default). The image is built here (linux/amd64) and loaded there.
# The web server's configuration is kept with the servers, not here.
set -e
HOST=${LIKYLY_SSH_HOST:-likyly-app-1}
cd "$(dirname "$0")/.."
DEST=app/likyly-mcp
docker build --platform linux/amd64 -t likyly-mcp:latest .
docker save likyly-mcp:latest | gzip | ssh "$HOST" "docker load"
ssh "$HOST" "mkdir -p $DEST"
rsync -az deploy/compose.yaml "$HOST:$DEST/compose.yaml"
ssh "$HOST" "cd $DEST && docker compose up -d && docker image prune -f >/dev/null"
sleep 4
ssh "$HOST" "docker exec likyly-mcp wget -qO- http://127.0.0.1:3200/health"; echo
