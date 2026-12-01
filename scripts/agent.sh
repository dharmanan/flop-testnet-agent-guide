#!/usr/bin/env bash
set -euo pipefail
umask 077
ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# A new terminal must not silently fall back to an older wallet if multiple guide wallets exist.
if [[ -z "${FLOP_GUIDE_DIR:-}" ]]; then
  shopt -s nullglob
  wallets=("$HOME"/.flop/agent-guide*/wallet.json)
  shopt -u nullglob
  if (( ${#wallets[@]} > 1 )); then
    printf 'Multiple guide wallets exist. Select FLOP_GUIDE_DIR explicitly before running any command.\n' >&2
    printf '  %s\n' "${wallets[@]%/wallet.json}" >&2
    exit 2
  fi
  if (( ${#wallets[@]} == 1 )); then D="${wallets[0]%/wallet.json}"; else D="$HOME/.flop/agent-guide"; fi
else
  D="$FLOP_GUIDE_DIR"
fi
W="$D/wallet.json"
CLI="$D/tools/node_modules/.bin/flop"
export NODE_PATH="$D/tools/node_modules"
export GUIDE_DIR="$D"
DEFAULT_PROMPT='Explain decentralized AI inference in two short sentences.'
mkdir -p "$D"
chmod 700 "$D"
[[ ! -f "$W" ]] || chmod 600 "$W"

fail() { echo "$*" >&2; exit 1; }
ready() { [[ -x "$CLI" ]] || fail 'Run this first: bash scripts/agent.sh setup'; }
wallet() { [[ -f "$W" ]] || fail 'Run this first: bash scripts/agent.sh wallet'; }
password() {
  read -rsp 'Wallet password: ' FLOP_PW; echo
  [[ -n "$FLOP_PW" ]] || fail 'Empty password'
  export FLOP_PW
}
trap 'unset FLOP_PW' EXIT
chain() { node "$ROOT/chain.cjs" "$@"; }

case "${1:-}" in wallet|claim|funded|run|recover|verify)
  command -v flock >/dev/null || fail 'flock is missing. Install util-linux or use a standard Codespace.'
  exec 9>"$D/operation.lock"
  flock -n 9 || fail 'Another guide command is still running. Wait for it to finish.' ;;
esac

case "${1:-}" in
setup)
  node -e 'if (+process.versions.node.split(".")[0] < 22) process.exit(1)' || fail 'Node.js 22 or newer is required.'
  command -v npm >/dev/null || fail 'npm is missing.'
  mkdir -p "$D/tools"
  cp -- "$ROOT/../package.json" "$ROOT/../package-lock.json" "$D/tools/"
  npm ci --prefix "$D/tools" --ignore-scripts --no-audit --no-fund --loglevel=error
  node -e 'require("@polkadot/api"); require("@polkadot/util-crypto")' || fail 'The blockchain library did not install correctly.'
  echo "FLOP CLI version: $("$CLI" --version)"
  echo 'Setup finished. Next: bash scripts/agent.sh wallet' ;;
wallet)
  ready
  if [[ -f "$W" ]]; then
    echo 'A wallet already exists. It was not changed.'
    chain balance
    exit 0
  fi
  echo 'Choose a password for your new wallet (at least 8 characters). Nothing appears while you type.'
  password
  read -rsp 'Repeat password: ' AGAIN; echo
  [[ "$FLOP_PW" == "$AGAIN" ]] || fail 'Passwords do not match. No wallet was created.'
  unset AGAIN
  chain wallet ;;
backup)
  wallet
  echo "Your encrypted wallet file: $W"
  if command -v code >/dev/null; then code -r "$W"; echo 'Opened in the editor. Copy all of its text into your password manager.'; fi ;;
balance)
  ready; wallet; chain balance ;;
limits)
  chain limits ;;
claim)
  ready; wallet
  [[ -z "${2:-}" || "${2:-}" == new ]] || fail 'Usage: bash scripts/agent.sh claim [new]'
  # Sends nothing and needs no password. It stops here, with the reason and the remaining time, while a wait applies.
  rc=0; chain claim-check "${2:-}" || rc=$?
  [[ $rc -ne 3 ]] || exit 0
  [[ $rc -eq 0 ]] || exit "$rc"
  echo 'Press Ctrl+C at any time to stop safely.'
  read -rp 'Request Testnet FLOP for this wallet? Type YES: ' CONFIRM
  [[ "$CONFIRM" == YES ]] || { echo 'Cancelled. Nothing was sent.'; exit 0; }
  password
  chain claim "${2:-}" ;;
funded)
  ready; wallet
  chain balance
  echo 'Only continue if your balance shows the grant arrived. This clears a local marker, not the server claim.'
  read -rp 'Type CONFIRMED: ' CONFIRM
  [[ "$CONFIRM" == CONFIRMED ]] || exit 0
  chain funded ;;
miners)
  ready; chain miners "${@:2}" ;;
run)
  ready; wallet
  chain plan "${@:2}"
  echo
  read -rp 'Your question for the AI (press Enter to use the example): ' PROMPT
  [[ -n "$PROMPT" ]] || PROMPT="$DEFAULT_PROMPT"
  [[ ${#PROMPT} -le 300 && ! "$PROMPT" =~ [[:cntrl:]] ]] || fail 'The question must be one line and at most 300 characters.'
  echo "Question: $PROMPT"
  echo 'This opens a real Testnet payment channel and spends the escrow shown above plus fees.'
  read -rp 'Type YES to continue: ' CONFIRM
  [[ "$CONFIRM" == YES ]] || { echo 'Cancelled. Nothing was spent.'; exit 0; }
  password
  GUIDE_PROMPT="$PROMPT" chain execute ;;
status)
  # No signing. Save recovery checkpoints only while exclusively holding the lock.
  ready; wallet
  if command -v flock >/dev/null; then
    exec 8>>"$D/operation.lock"
    if flock -n 8; then export GUIDE_STATUS_CHECKPOINT=1; else export GUIDE_LOCK_HELD=1; fi
  fi
  chain status ;;
recover)
  ready; wallet
  rc=0; chain recover-plan "${2:-}" || rc=$?
  [[ $rc -ne 2 ]] || exit 0
  [[ $rc -eq 0 ]] || exit "$rc"
  echo 'This sends one real Testnet transaction for the channel above. Its fee is not refunded.'
  read -rp 'Type YES to continue: ' CONFIRM
  [[ "$CONFIRM" == YES ]] || { echo 'Cancelled. Nothing was sent.'; exit 0; }
  password
  chain recover-run ;;
verify)
  ready; chain verify "${@:2}" ;;
example)
  ready; chain example ;;
*)
  echo 'Commands: setup | wallet | backup | balance | limits | claim [new] | funded | miners [--all] | run [MODEL] [--miner ADDRESS [--endpoint URL]] | status | recover [CHANNEL_ID] | verify [TX_HASH BLOCK [ADDRESS]] | example'
  exit 1 ;;
esac
