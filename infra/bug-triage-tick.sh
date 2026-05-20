#!/bin/bash
# bug-triage-tick.sh — runs every 2 min via cron. Decides whether to
# fire a full Claude triage run based on (a) elapsed time since last run
# and (b) burst of newly-filed bugs since last run. Acquires flock so
# overlapping ticks (or a long-running prior triage) cause silent exit.
#
# State lives in /var/lib/bug-triage/state.json (read + written here).
# The actual Claude session is launched by bug-triage-run.sh.
#
# Triage scope: both PROD and TEST env bug logs. Counts/totals are summed.

set -euo pipefail

STATE_DIR=/var/lib/bug-triage
STATE_FILE=$STATE_DIR/state.json
LOCK_FILE=$STATE_DIR/triage.lock
LOG_FILE=$STATE_DIR/logs/tick.log
RUN_SCRIPT=/usr/local/bin/bug-triage-run.sh

PROD_SVC_USER=myapp-prod-svc
PROD_CONTAINER=myapp-prod-backend
TEST_SVC_USER=myapp-test-svc
TEST_CONTAINER=myapp-test-backend

log() {
    echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*" >>"$LOG_FILE"
}

exec 200>"$LOCK_FILE"
if ! flock -n 200; then
    log "tick skipped — lock held"
    exit 0
fi

if [[ ! -s "$STATE_FILE" ]]; then
    log "state file missing or empty — aborting"
    exit 1
fi
LAST_RUN_TS=$(jq -r '.last_full_run_ts // 0' "$STATE_FILE")
INTERVAL=$(jq -r '.interval_seconds // 300' "$STATE_FILE")
THRESHOLD=$(jq -r '.burst_threshold // 5' "$STATE_FILE")

NOW=$(date +%s)
ELAPSED=$((NOW - LAST_RUN_TS))

# Pull bug logs from both envs. Each env runs against its own DB so totals
# add. If either env's mgmt command fails, fall back to that env returning 0.
pull_env() {
    local svc_user=$1
    local container=$2
    sudo -n -i -u "$svc_user" podman exec -i "$container" \
        python manage.py app_open_bugs 2>>"$LOG_FILE" \
        || echo '{"attention": []}'
}
PROD_JSON=$(pull_env "$PROD_SVC_USER" "$PROD_CONTAINER")
TEST_JSON=$(pull_env "$TEST_SVC_USER" "$TEST_CONTAINER")

count_new_since() {
    echo "$1" | jq --argjson cutoff "$LAST_RUN_TS" '
        [.attention[] | select(.status == "NEW") |
         select((.created_at | sub("\\.[0-9]+"; "") | sub("\\+00:00$"; "Z") | fromdateiso8601) > $cutoff)] | length
    ' 2>>"$LOG_FILE" || echo 0
}
PROD_NEW=$(count_new_since "$PROD_JSON")
TEST_NEW=$(count_new_since "$TEST_JSON")
NEW_SINCE=$((PROD_NEW + TEST_NEW))

PROD_OPEN=$(echo "$PROD_JSON" | jq '.attention | length')
TEST_OPEN=$(echo "$TEST_JSON" | jq '.attention | length')
TOTAL_OPEN=$((PROD_OPEN + TEST_OPEN))

SHOULD_FIRE=0
REASON=""
if (( ELAPSED >= INTERVAL )); then
    SHOULD_FIRE=1
    REASON="interval elapsed (${ELAPSED}s >= ${INTERVAL}s)"
fi
if (( NEW_SINCE >= THRESHOLD )); then
    SHOULD_FIRE=1
    REASON="burst (${NEW_SINCE} new bugs >= ${THRESHOLD})"
fi

# Skip when nothing to do — saves Claude tokens on quiet days.
# A new bug arriving bumps NEW_SINCE on the next tick and re-arms the fire.
if (( TOTAL_OPEN == 0 )) && (( LAST_RUN_TS > 0 )); then
    SHOULD_FIRE=0
    REASON="quiet (0 open bugs prod+test)"
fi

log "tick: elapsed=${ELAPSED}s new_since=${NEW_SINCE}(prod=${PROD_NEW},test=${TEST_NEW}) open=${TOTAL_OPEN}(prod=${PROD_OPEN},test=${TEST_OPEN}) fire=${SHOULD_FIRE} reason='${REASON}'"

if (( SHOULD_FIRE == 1 )); then
    log "tick: firing run script (reason: ${REASON})"
    tmpf=$(mktemp)
    jq --arg ts "$NOW" --arg iso "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg reason "$REASON" \
        '.last_full_run_ts = ($ts | tonumber) | .last_full_run_iso = $iso | .last_full_run_outcome = "in_progress" | .last_fire_reason = $reason' \
        "$STATE_FILE" > "$tmpf" && mv "$tmpf" "$STATE_FILE"
    if "$RUN_SCRIPT" >>"$STATE_DIR/logs/run-${NOW}.log" 2>&1; then
        OUTCOME="ok"
    else
        OUTCOME="failed"
    fi
    tmpf=$(mktemp)
    jq --arg outcome "$OUTCOME" '.last_full_run_outcome = $outcome' "$STATE_FILE" > "$tmpf" && mv "$tmpf" "$STATE_FILE"
    log "tick: run completed outcome=${OUTCOME}"
fi
