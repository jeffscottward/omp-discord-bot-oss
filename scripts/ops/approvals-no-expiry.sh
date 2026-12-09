#!/usr/bin/env bash
# Owner 2026-10-26: approval buttons never expire (private tailnet, owner-only Discord).
# Needs no root. If started with sudo, every step runs as owner (git credentials, file ownership).
set -euo pipefail
if [ "$(id -u)" = 0 ]; then exec sudo -u owner -H XDG_RUNTIME_DIR=/run/user/1000 bash "$0" "$@"; fi
cd /home/owner/Github/tools/omp-discord-bot
trap 'git checkout -- gate/queue.ts src/ask/approvals.ts gate/bin-trusted/omp-approve 2>/dev/null' ERR
git pull -q --rebase
sed -i 's|^export const APPROVAL_TTL_MS = 30 \* 60_000;|// Owner 2026-10-26: approvals never expire (private tailnet, owner-only). ~100 years (finite: the value is in the signed hash).\nexport const APPROVAL_TTL_MS = 100 * 365 * 86_400_000;|' gate/queue.ts
sed -i 's|not approved within 30 minutes|not approved|g' src/ask/approvals.ts
sed -i 's| Expires in ${mins} min\.`| No expiry.`|g' src/ask/approvals.ts
sed -i -E 's/wait up to 29 min/wait (no expiry; stops after 29 min, check again with --wait-id)/' gate/bin-trusted/omp-approve 2>/dev/null || true
# Each change must have landed; a sed that matches nothing would pass silently.
[ "$(grep -c '100 \* 365 \* 86_400_000' gate/queue.ts)" = 1 ] || { echo "ABORT: TTL not changed"; exit 1; }
[ "$(grep -c 'Expires in' src/ask/approvals.ts)" = 0 ] || { echo "ABORT: 'Expires in' text left"; exit 1; }
[ "$(grep -c 'within 30 minutes' src/ask/approvals.ts)" = 0 ] || { echo "ABORT: '30 minutes' text left"; exit 1; }
npx tsc --noEmit -p .
set +e; T=$(bun test 2>&1); set -e; echo "$T" | tail -3
echo "$T" | grep -qE "^ *0 fail" || { echo "ABORT: tests fail; nothing committed"; git checkout -- gate/queue.ts src/ask/approvals.ts gate/bin-trusted/omp-approve; exit 1; }
git add gate/queue.ts src/ask/approvals.ts gate/bin-trusted/omp-approve
git commit -qm "approvals never expire (owner 2026-10-26: private tailnet, owner-only)"
git push -q
git log --oneline -1
systemd-run --user --collect /home/owner/.local/share/omp-discord-bot-live/current/scripts/restart-when-idle.sh
