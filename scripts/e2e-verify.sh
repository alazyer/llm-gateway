#!/usr/bin/env bash
# e2e-verify.sh — End-to-end verification matrix for the llm-gateway.
#
# Codifies the COM-434 acceptance matrix: 2 prompts × 3 endpoints = 6
# request/response pairs. Point it at any running gateway instance and it
# prints a Go/No-Go table, mirroring the manual verification flow.
#
# Usage:
#   PORT=3002 pnpm dev          # start the gateway on a non-default port
#   ./scripts/e2e-verify.sh     # run the matrix against it
#
# Environment:
#   E2E_BASE_URL  gateway base URL            (default: http://localhost:3002)
#   E2E_MODEL     model name to send          (default: glm-5.1)
#   E2E_AUTH      gateway auth token, if any   (default: unset)
#
# Requirements: bash, curl. No jq or node needed — JSON bodies are built in
# pure bash via json_escape, so the script runs anywhere curl does.
#
# Exit code: 0 when all 6 pass, 1 otherwise.

set -uo pipefail

BASE_URL="${E2E_BASE_URL:-http://localhost:3002}"
MODEL="${E2E_MODEL:-glm-5.1}"
AUTH_HEADER=()

if [[ -n "${E2E_AUTH:-}" ]]; then
  AUTH_HEADER=(-H "Authorization: Bearer ${E2E_AUTH}")
fi

PROMPTS=(
  "Hi"
  "List all files in the current directory"
)

declare -a RESULTS=()
PASS_COUNT=0
FAIL_COUNT=0

# json_escape <string> — minimal JSON string escaping in pure bash.
# Output is the quoted JSON string literal (no surrounding quotes needed).
json_escape() {
  local s="$1"
  # Escape backslash and double-quote first, then control chars.
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  s="${s//$'\t'/\\t}"
  printf '"%s"' "$s"
}

# post <endpoint> <json-body>
# Sets globals: HTTP_STATUS, HTTP_BODY
post() {
  local url="$1"
  local body="$2"
  local tmp
  tmp="$(mktemp)"
  HTTP_STATUS="$(curl -s -o "$tmp" -w '%{http_code}' \
    -X POST "$url" \
    ${AUTH_HEADER[@]+"${AUTH_HEADER[@]}"} \
    -H 'Content-Type: application/json' \
    --data "$body" \
    --max-time 120)"
  HTTP_BODY="$(cat "$tmp")"
  rm -f "$tmp"
}

# has_non_empty_content <body> <endpoint>
# Heuristic: a genuine upstream response is a 200 with a non-empty body
# containing a recognizable stop/finish marker or content text. Empty 200s
# are treated as failures.
has_non_empty_content() {
  local body="$1"
  local endpoint="$2"
  case "$endpoint" in
    /v1/responses)
      [[ -n "$body" && "$body" =~ (output|finish_reason|status) ]] ;;
    /v1/chat/completions)
      [[ -n "$body" && "$body" =~ (finish_reason|choices) ]] ;;
    /v1/messages)
      [[ -n "$body" && "$body" =~ (stop_reason|content) ]] ;;
    *)
      [[ -n "$body" ]] ;;
  esac
}

printf 'Gateway: %s (model: %s)\n\n' "$BASE_URL" "$MODEL"

for prompt in "${PROMPTS[@]}"; do
  for endpoint in /v1/responses /v1/chat/completions /v1/messages; do
    case "$endpoint" in
      /v1/responses)
        body="$(printf '{"model":"%s","input":%s,"stream":false}' "$MODEL" "$(json_escape "$prompt")")"
        ;;
      /v1/chat/completions)
        body="$(printf '{"model":"%s","messages":[{"role":"user","content":%s}],"stream":false}' "$MODEL" "$(json_escape "$prompt")")"
        ;;
      /v1/messages)
        body="$(printf '{"model":"%s","messages":[{"role":"user","content":%s}],"max_tokens":512,"stream":false}' "$MODEL" "$(json_escape "$prompt")")"
        ;;
    esac

    post "${BASE_URL}${endpoint}" "$body"

    local_status="$HTTP_STATUS"
    if [[ "$local_status" == "200" ]] && has_non_empty_content "$HTTP_BODY" "$endpoint"; then
      mark="✅ PASS"
      PASS_COUNT=$((PASS_COUNT + 1))
    else
      mark="❌ FAIL"
      FAIL_COUNT=$((FAIL_COUNT + 1))
    fi

    # Truncate body for the table; the full body is not needed to judge pass/fail.
    printf '| %-22s | %-42s | %s (HTTP %s)\n' "$endpoint" "$prompt" "$mark" "$local_status"
  done
done

printf '\nSummary: %d passed, %d failed (of 6)\n' "$PASS_COUNT" "$FAIL_COUNT"

if [[ "$FAIL_COUNT" -eq 0 ]]; then
  printf '\nRecommendation: ✅ GO\n'
  exit 0
else
  printf '\nRecommendation: ❌ NO-GO — %d request(s) failed.\n' "$FAIL_COUNT"
  printf 'Re-run with E2E_BASE_URL / E2E_MODEL set to the instance under test.\n'
  exit 1
fi
