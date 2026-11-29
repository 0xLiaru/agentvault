#!/usr/bin/env bash
# One command for the demo: local validator with AgentVault + dashboard on http://localhost:3000
#   bash scripts/start-local.sh          keep the existing local chain
#   RESET=1 bash scripts/start-local.sh  start from an empty chain (needed after changing the program)
set -e
cd "$(dirname "$0")/.."
PROGRAM_ID=Dnm5tQcPXbMAWD6x7gPn2SYhURm9F3CYZKCX3fb6Hv4C
LEDGER="$HOME/.agentvault-ledger"

[ -f target/deploy/agent_vault.so ] || anchor build

if ! solana -u localhost cluster-version >/dev/null 2>&1; then
  ARGS=(--quiet --ledger "$LEDGER")
  if [ -n "$RESET" ] || [ ! -d "$LEDGER" ]; then ARGS+=(--reset --bpf-program "$PROGRAM_ID" target/deploy/agent_vault.so); fi
  # setsid: the validator keeps running when this terminal closes.
  setsid solana-test-validator "${ARGS[@]}" >/tmp/agentvault-validator.log 2>&1 < /dev/null &
  for i in $(seq 1 60); do solana -u localhost cluster-version >/dev/null 2>&1 && break; sleep 1; done
fi
echo "Validator: $(solana -u localhost cluster-version)"

cd dashboard
[ -f .env.local ] || echo "NEXT_PUBLIC_NETWORK=testnet" > .env.local
[ -d node_modules ] || npm install
[ -d .next ] || npm run build
echo "Dashboard: http://localhost:3000  (local chain: http://localhost:3000/?network=localnet)"
exec npx next start -p 3000
