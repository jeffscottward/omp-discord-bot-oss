# vertex-portfolio-source-state-deploy

Flow: short
Card: vertex-portfolio-source-state-deploy
Stack: vertex
Risk: service-deploy (web app only; no engine, no trading unit)

## Target
- Repo: ~/Github/trading/vertex-research-public (base vertex/rebuild-darkfactory-20260921). PR #318 merged as c1dceeb02a46599f6b165d5874d0bfd47d1025c9 (card vertex-portfolio-source-state-split).
- Deploy the web app (vertex-web.service) only, after 16:00 ET or before 08:30 ET. Never during market hours.

## Steps
1. `git fetch origin`. Take the current base tip T. Check `git merge-base --is-ancestor c1dceeb0 T`. Read the deployed SHA on RemoteVPS (`apps/web/dist/DEPLOYED_SHA`). If the deployed SHA already contains c1dceeb0, skip to step 5.
2. Dispatch `ci.yml` on T (exact-SHA rule, AGENTS.md "Release checklist"); confirm the run's `head_sha` == T and all lanes pass.
3. `fm claim vertex-portfolio-source-state-deploy deploy:remotevps-web`; inside `flock /tmp/vertex-research-public-integrate.lock` follow infra/remotevps/README.md "Deploy a new web build" steps 1-8 for T (build worktree, backup, rsync, stage-runtime.sh, restart-when-idle.sh, Caddyfile reload, CSP check, prune). Never restart Nautilus, the IB gateway, the exec node, the recovery bridge or a trading container.
4. Release the deploy claim.
5. Live check (headless Chrome on the rig, never JEV): from a checkout with @playwright/test run `node ~/Github/tools/vertex-shot/vertex-portfolio-states.mjs /tmp/vertex-portfolio-states-live`. Pass: `deployedTitles.missing` is empty for the four new titles ("Portfolio source not configured for", "No portfolio snapshot received yet for", "Portfolio source not responding for", "Portfolio source reported no portfolio data for"), the old title "Portfolio source sent no portfolio data for" is gone, and `pageErrors` are empty. The agent viewer has no account scope (card vertex-agent-viewer-scope-grant-route), so the projection screenshot shows "No account scopes yet"; that is expected. Do not share the full-page screenshots (they show account balances); attach only the projection-panel crops.

## Acceptance check
- Deployed SHA contains c1dceeb0; exact-SHA CI green on it; restart-when-idle exit 0; CSP check passed.
- Live check passes as in step 5.
- Then write both receipts:
  - `fm receipt vertex-portfolio-source-state-split done "PR #318 merged c1dceeb0; deployed <T>; states verified by tests; live check: new titles served, no page errors (states not visible live: agent viewer has no scope, card vertex-agent-viewer-scope-grant-route)" --verified tests --evidence https://github.com/owner/vertex-research-public/pull/318 --evidence <live result.json> --decisions-none`
  - `fm receipt vertex-portfolio-source-state-deploy done "<deploy summary>" --verified live --evidence <deploy log / result.json>`

## Re-scope (owner pick 2026-11-19, https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000943718400)
The stale check was wrong: it looked for vertex-web.service on the rig. The unit lives on RemoteVPS as a SYSTEM unit (/etc/systemd/system/vertex-web.service, vite preview on 127.0.0.1:3450, tailnet via the vertex-web-tailnet container). Follow infra/remotevps/README.md "Deploy a new web build": build the merged SHA on the rig, rollback copy (dist.bak-<TS> + .wrangler.bak-<TS>) on RemoteVPS, restart only via restart-when-idle.sh. Web only: no exec-engine deploy, no arming or orders. Deploy only after 16:00 ET or before 08:30 ET.
