#!/usr/bin/env bash
# what a crashed core node left behind: the end of its log, its stack trace resolved against the node binary, and the host limits a crash can depend on.
# Usage: report-node-crash.sh <node.log> <node binary>
set -u
node_log="$1"
node_binary="$2"

echo "=== $node_log, last 120 lines ==="
tail -n 120 "$node_log"

frames=$(grep -aoE '^ *[0-9]+# 0x[0-9A-Fa-f]+' "$node_log" | awk '{ print $2 }')
if [ -n "$frames" ]; then
    # the node prints each frame as an offset from where it was loaded; a binary linked at a fixed address needs that address added back.
    load_address=$(readelf -lW "$node_binary" | awk '$1 == "LOAD" { print $3; exit }')
    echo "=== stack trace resolved in $node_binary, load address $load_address ==="
    for frame in $frames; do
        printf '%s  ' "$frame"
        addr2line -f -C -i -p -e "$node_binary" "$(printf '0x%x' $((frame + load_address)))" | tr '\n' ' '
        echo
    done
fi

watch_log="$(dirname "$node_log")/watch.log"
if [ -f "$watch_log" ]; then
    echo "=== memory and mapping count, last 30 samples ==="
    tail -n 30 "$watch_log"
fi

echo "=== host ==="
uname -r
free -m
df -h .
sysctl vm.max_map_count vm.overcommit_memory
cat /sys/kernel/mm/transparent_hugepage/enabled
