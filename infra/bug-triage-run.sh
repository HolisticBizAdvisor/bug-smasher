#!/bin/bash
# bug-triage-run.sh — invoked by bug-triage-tick.sh when a full
# triage run is warranted. Spawns a headless `claude -p` session that
# reads the prompt at /var/lib/bug-triage/triage-prompt.md and acts
# on the prod bug log.
#
# Runs as the cron user (claudeadmin). Inherits the global CLAUDE.md and
# memory dir. Uses --permission-mode bypassPermissions because there is
# no human to approve tool calls; the prompt itself defines the autonomy
# boundary (see hard constraints in triage-prompt.md).

set -euo pipefail

# Cron strips PATH and HOME — restore both so claude finds its config.
export HOME=/home/claudeadmin
export PATH=/home/claudeadmin/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

PROMPT_FILE=/var/lib/bug-triage/triage-prompt.md
CLAUDE=/home/claudeadmin/.local/bin/claude

if [[ ! -x "$CLAUDE" ]]; then
    echo "claude CLI not found at $CLAUDE — aborting" >&2
    exit 1
fi
if [[ ! -s "$PROMPT_FILE" ]]; then
    echo "triage prompt file missing or empty: $PROMPT_FILE" >&2
    exit 1
fi

PROMPT=$(cat "$PROMPT_FILE")

# claude reads CWD as the workspace; pin to claudeadmin's home so the
# global CLAUDE.md + memory dir resolve identically to an interactive run.
cd /home/claudeadmin

# 30-minute upper bound. If a single run exceeds this, kill it — the next
# cron tick will fire a fresh session. The bug log is durable; no state lost.
set +e
timeout 1800 "$CLAUDE" \
    -p "$PROMPT" \
    --permission-mode bypassPermissions \
    --model claude-opus-4-7
EXIT=$?
set -e

echo "claude exit code: $EXIT"
exit $EXIT
