#!/bin/sh
# Deploys the hosted LIKYLY MCP (mcp.likyly.com) on LIKYLY's two application servers, one after the
# other: the one that answers takes the requests of the one that restarts. They are SSH hosts of
# ~/.ssh/config; LIKYLY_SSH_HOST chooses others. The image is built here (linux/amd64) and loaded
# there. The first failure stops everything: the next server keeps the previous version.
# The web server's configuration is kept with the servers, not here.
set -e
HOSTS=${LIKYLY_SSH_HOST:-likyly-app-1 likyly-app-2}
cd "$(dirname "$0")/.."
DEST=app/likyly-mcp
docker build --platform linux/amd64 -t likyly-mcp:latest .
for host in $HOSTS; do
  echo "== $host"
  docker save likyly-mcp:latest | gzip | ssh "$host" "docker load"
  ssh "$host" "mkdir -p $DEST"
  rsync -az deploy/compose.yaml "$host:$DEST/compose.yaml"
  ssh "$host" "cd $DEST && docker compose up -d && docker image prune -f >/dev/null"
  # wget fails, and so does this script, when the server does not answer.
  sleep 4
  ssh "$host" "docker exec likyly-mcp wget -qO- http://127.0.0.1:3200/health"; echo
done
