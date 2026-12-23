#!/bin/sh
# Optional convenience wrapper. Plain docker compose works without this file.
set -eu
cd "$(dirname "$0")"
server() { docker compose -f compose.yaml "$@"; }
case ${1:-help} in
  up) server up -d --build ;;
  build) server build ;;
  stop) server down ;;
  url) server exec -T admin cat /tmp/admin-url ;;
  logs) server logs --tail 100 admin ;;
  check) server config --quiet ;;
  list|status|ca|render|apply|add|disable|enable|rotate|https)
    server exec -T admin node scripts/tenants.mjs "$@" ;;
  *)
    echo "Usage: sh deploy/tenants/pi.sh up | url | stop | build | logs | check | list | status | ca | render | apply | add|disable|enable|rotate <name> | https <mode>"
    [ "${1:-help}" = help ] || exit 1 ;;
esac
