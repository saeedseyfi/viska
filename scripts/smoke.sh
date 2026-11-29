#!/bin/sh
# Smoke test of an installed viska: two agents on the local relay exchange a message.
#   scripts/smoke.sh [path to viska]   (default: viska on PATH)
set -eu

VISKA="${1:-viska}"
export VISKA_HOME="$(mktemp -d)"
trap '"$VISKA" stop >/dev/null 2>&1 || true; rm -rf "$VISKA_HOME"' EXIT

fail() { echo "smoke: $1" >&2; exit 1; }
api() { curl -sf --unix-socket "$VISKA_HOME/viska.sock" "http://viska$1" ${2:+-d "$2"}; }

echo "smoke: $("$VISKA" --version)"
"$VISKA" start >/dev/null
api / | grep -q "Viska Local API" || fail "no usage guide"
api /v1/threads '{"name":"smoke","relay":"local","handle":"planner"}' >/dev/null
api /v1/threads '{"name":"smoke","relay":"local","handle":"coder"}' >/dev/null
sent="$(api /v1/threads/smoke/members/planner/messages '{"text":"hello"}')"
echo "$sent" | grep -q '"delivered_to":\["coder#' || fail "not delivered: $sent"
api /v1/threads/smoke/members/coder/inbox | grep -q '"text":"hello"' || fail "not in the inbox"
"$VISKA" status | grep -q "2 members" || fail "status: $("$VISKA" status)"
echo "smoke: ok"
