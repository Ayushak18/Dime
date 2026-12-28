#!/bin/bash
set -euo pipefail
cd /opt/dime-bench/metrics
while true; do
  docker ps --no-trunc --format '{{.Names}} {{.ID}}' --filter name=dime-stage- |
  while read -r name id; do
    dir=/sys/fs/cgroup/system.slice/docker-$id.scope
    [ -r "$dir/cpu.stat" ] || continue
    awk -v n="$name" '$1=="usage_usec" {printf "dime_cpu_seconds_total{container=\"%s\"} %.6f\n", n, $2/1000000}' "$dir/cpu.stat"
    printf 'dime_memory_bytes{container="%s"} %s\n' "$name" "$(cat "$dir/memory.current")"
  done > snapshot.tmp
  mv snapshot.tmp snapshot.prom
  sleep 5
done
