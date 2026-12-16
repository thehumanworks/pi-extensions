#!/usr/bin/env bash
set -euo pipefail
spec=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp "$spec/Completion.tla" "$spec/Completion.cfg" "$work/"
node "$spec/runtime.mjs" > "$work/Runtime.tla"
cd "$work"
export JAVA_TOOL_OPTIONS="-Xmx512m -XX:ActiveProcessorCount=2"
tlc -workers 1 -cleanup -config Completion.cfg Runtime.tla
