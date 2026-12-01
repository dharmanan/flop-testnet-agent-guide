# FLOP Testnet Agent Guide

English | [Türkçe](README.tr.md)

This is an independent community guide. It is not made or run by FLOP Labs. The two miner sources it uses, TensorMesh and the Tayadesu list, are community projects too, not the official FLOP gateway.

You don't need a GPU or your own miner to take part in FLOP. Miners provide compute, and as an Agent you pay for a small slice of it.

I connected to an independent miner from GitHub Codespaces, asked Qwen3 8B a question, paid 3.5 Testnet FLOP and checked on the blockchain that 3.5 Agent vouchers were minted to my wallet. No gateway API key, no GPU rental.

This guide lets you do the same with ready scripts. You copy a command, press Enter, and read what comes back.

## 1. Open a Codespace

1. Click Fork at the top right of this page.
2. Click Create fork to make a copy under your GitHub account.
3. In your fork, click the green Code button.
4. Open the Codespaces tab and click Create codespace on main.
5. Use the Terminal panel at the bottom. If it isn't visible, choose Terminal, New Terminal from the top menu.

Paste each command into the terminal and press Enter. Wait for it to finish before you run the next one.

## 2. Install the tools

```bash
bash scripts/agent.sh setup
```

This takes about a minute. It installs FLOP CLI 0.10.5 and the library that reads blockchain data. It needs Node.js 22 or newer, which a normal Codespace already has. At the end you should see the CLI version and `Setup finished`. Setup uses `npm ci` with the repository’s `package-lock.json` to install the same locked dependency versions into `~/.flop/agent-guide/tools`. Package lifecycle scripts are disabled. Running setup again replaces that tools directory’s `node_modules` with the locked installation.

Everything the guide saves goes into `~/.flop/agent-guide` inside your Codespace. If you stop the Codespace and open it again, your wallet and progress are still there and you don't repeat the setup. If you delete the Codespace, they are gone.

![Dependency setup](images/07-dependency-setup.png)

![Agent environment and balance after my own session](images/01-agent-environment.png)

## 3. Create your wallet

```bash
bash scripts/agent.sh wallet
```

The terminal asks for a password, then asks you to repeat it. Use at least 8 characters. Nothing appears on screen while you type, which is normal.

The script creates a new random key and saves it as an encrypted Polkadot JSON keystore. When it finishes you see only your public address and the file location:

```text
Wallet created.
Address: 5...
File:    /home/codespace/.flop/agent-guide/wallet.json
```

The wallet is stored outside the repository, and a wallet that already exists is never overwritten. If you run the command again, it prints your existing address and leaves the file alone. The script never shows a recovery phrase, a seed or a private key, and it never writes your password anywhere.

Because there is no recovery phrase, the encrypted file and your password are the only way back to this wallet. Back them up now:

```bash
bash scripts/agent.sh backup
```

This opens the encrypted file in the editor. Copy all of its text into your password manager and keep your password next to it. To restore it in a new Codespace, run the setup command again, then:

```bash
mkdir -p ~/.flop/agent-guide
code ~/.flop/agent-guide/wallet.json
```

Paste the text into the empty editor, save with Ctrl+S, and check it with `bash scripts/agent.sh balance`.

Use this wallet only for Testnet. Never upload the wallet file or your password to GitHub, and keep them out of screenshots. The repository's `.gitignore` blocks wallet, key and secret files as an extra safety net.

Check your address and balance:

```bash
bash scripts/agent.sh balance
```

A new wallet shows `Finalized balance: 0 FLOP`.

![Encrypted wallet creation](images/08-wallet-creation.png)

## 4. Get Testnet FLOP from the faucet

```bash
bash scripts/agent.sh limits
```

This reads the faucet's current conditions. On November 30, 2026 it showed a first grant of 1 FLOP for a new Agent wallet and a refill of 10 FLOP, with a limit of 10 FLOP per wallet in a rolling 24 hours. These values come from the faucet and can change, so the command reads them live. This guide has not verified when refill eligibility starts or how the faucet counts its cooldown, so don't plan around a fixed waiting time. The claim command prints the faucet's own answer.

![Faucet conditions and my funded wallet](images/02-faucet-funding.png)

Note for Codespaces and other shared cloud environments: the faucet can restrict requests by IP address, and many users in a shared environment can share one public address. You can therefore get an `ip_cooldown` answer on a wallet that never asked before, because someone else on the same address asked recently. This is a restriction of the faucet, not an error of your wallet or of this guide. Wait for the time the script shows and run `claim` again.

Now request funds for your wallet:

```bash
bash scripts/agent.sh claim
```

Type YES in capital letters, then enter your wallet password. You are asked for these two things only once, even if the script has to retry. Keep the terminal open and don't start anything else while it works. All times the script prints are in UTC.

The script sends one claim and then looks at the result:

* If the faucet accepts it, the script does not trust a higher balance alone. It looks for the faucet's transfer on the blockchain: sent from the faucet's own address to your wallet, for at least the grant amount. You see `FINALIZED` when that transfer is in a finalized block, `INCLUDED` when it is in a block that is not final yet, and `NOT CONFIRMED` when the faucet said yes but the transfer is not on the chain yet. The script checks for a few minutes and tells you which one it reached.
* If the answer is unclear (an unknown HTTP 503 outcome, a plain “Faucet busy; retry with the same nonce” message, `grant_pending`, or a timeout), the script does not create a new claim. It keeps the claim number (called a nonce) in a file and sends the same claim again, up to 5 attempts in total, with at least 2 minutes between attempts. If the faucet asks for a longer wait, the script waits that long. If it asks for more than 15 minutes, the script stops and saves the time you can try again. Before every repeat it checks the chain for the funding; a failed or incomplete scan blocks the request. A long scan saves finalized progress and may need another run. Unfinalized blocks are checked again to handle reorganizations. It also checks your balance on the blockchain. A balance that went up makes the script look for the transfer record first, and without a record it asks the faucet about the same claim instead of believing the balance.
* If the faucet clearly says no, the script stops right away and does not retry. This covers a full daily limit, a closed faucet, a wallet that reached its own limit, a cooldown and similar answers. A wrong password or a different network also stop everything before anything is sent. The script names the reason of the wait, because the restrictions are different things:
  * **IP address cooldown** (when the reason is `ip_cooldown`): the faucet limits how often one network address can request funds. It is not about your wallet.
  * **Wallet limits** are separate from IP limits. The exact wallet cooldown reason codes have not been verified.
  * **Per wallet limit**: your wallet reached the amount allowed per wallet in a rolling 24 hours.
  * **Daily distribution limit**: the faucet gave out its total for the day to all users together.

  For a definite refusal, the faucet reports that nothing was paid and your nonce stays in your record. If the faucet states how long to wait, the script says so. If it does not, the time the script prints (in UTC) is only its own minimum, not a time the faucet promised. A reason the script does not know is shown as the faucet reported it, without a guessed cause.
* If the faucet says a claim failed and nothing was paid, the script marks the claim as refused and stops. It keeps the old nonce in your claim record and never starts a new claim by itself. If you decide to start a fresh one, run `bash scripts/agent.sh claim new`.
* If the faucet answers HTTP 409 and says the nonce was already used (`nonce_reused`), nothing was paid. The script then signs a higher nonce, above the floor the faucet names, with the same 2 minute spacing and the same 5 attempt limit. This only happens while no earlier request of the same claim was uncertain. If one was, that request may have been accepted, so the script reconciles the same nonce and never creates a new one. Any other HTTP 409 answer stops without a new nonce.
* Every faucet attempt adds one line to `claim-telemetry.jsonl` in the guide folder (owner-only, the last 500 lines are kept): time, attempt number, nonce, result, HTTP status, reason code, retry-after seconds and the faucet's `pendingGrants`. It stores no address, password, signature, transaction hash or message text, and it never delays a claim.
* Press Ctrl+C at any time to stop safely. Your claim record stays in place, and the next `claim` command continues with the same nonce.

The current nonce stays in the claim record. Up to 20 older claims are kept in a history list in the same file. The FLOP CLI documents that repeating a claim with the same nonce reads the earlier claim back. FLOP's own docs also say a 503 is a refused or unconfirmed request and not a reason to create another wallet. Even so, don't run `claim` again and again by hand. The script already handles the retries.

If the result is still unclear after 5 attempts, the script keeps your claim record and waits at least 30 minutes before one attempt per later run. This is a client-side precaution, not a FLOP rule. Check your balance, wait a while and run `claim` again. It continues with the same nonce.

```bash
bash scripts/agent.sh balance
```

What I saw in my live tests:

* My first claim ended without a clear answer, and the grant arrived about 40 minutes after it. The faucet accepted the claim on the third attempt of my controlled retries. I used the same nonce all the time, and no new nonce and no new wallet were created. I checked the result on the blockchain afterwards: the transfer of 1 FLOP from the faucet's address is in finalized block 483163, and the wallet ended up with a finalized balance of 1 FLOP.

```text
Wallet:        5CtsF3DiD62V1Ed8iugkz2WMZiqfdAiJXJAcQ99Um1fKdbZA
Nonce:         1796073713713
Transaction:   0xf9b3bfd4b000f21ca3250a73943f8b1e1775ab705a6cd1f5b387693142587b25
Finalized balance: 1 FLOP
```

* Forty minutes is only what happened to me. It is not a promised time. It can be faster, slower or end with a refusal.
* The automatic retry loop was verified live with a refill claim: five attempts, one nonce, 120 seconds apart, one password and one YES. A successful automatic funding through this loop has not been verified live yet.
* After my first inference had settled, my refill claim (nonce 1796079799549) still returned HTTP 503, and it did not change after the inference either. The faucet describes the 10 FLOP refill as available after a grant was spent in a settled session. I could not confirm when a refill really becomes available. Plan your first session with the 1 FLOP you receive, and treat a refill as a bonus, not as a given.



The later refill request returned HTTP 429, `RATE_LIMITED`, `ip_cooldown`; its cause was not established. A 429 stops automatic retries and says nothing about refill eligibility. An HTTP 503 can be uncertain, in which case the script keeps the same nonce. The official CLI classifies a structured `FAUCET_REFUSED` with reason `faucet_busy` as unpaid. For a matching nonce with no earlier uncertain result, the script records the refusal; after the required wait and a complete chain check, `claim new` can start a claim with a higher nonce. If an earlier outcome was uncertain or the nonce does not match, it keeps the original nonce.

![Checking an uncertain faucet claim](images/09-faucet-reconciliation.png)

![Successful first 1 FLOP funding](images/09-faucet-funding.png)

![Earlier automatic retry behavior, shown as historical output](images/11-automatic-faucet-retry.png)

A command can report an error while the funds still arrive, so `balance` is always the final word. If your balance shows the grant but `claim` keeps reporting an unfinished claim, you can clear the local marker with `bash scripts/agent.sh funded`. Type CONFIRMED only when you see the funds in your balance. This changes nothing on the faucet, and the old nonce moves to the history list.

## 5. Run your first inference

Inference means asking an AI model a question and getting an answer. You buy it from an independent miner with Testnet FLOP. One command does it:

```bash
bash scripts/agent.sh run
```

You don't enter any miner address, endpoint, model or amount. The script does the following for you:

1. Reads your balance from the blockchain after checking the network's genesis hash.
2. Reads the community miner lists and keeps only miners that pass its checks. Both sources are independent community services, not the official FLOP gateway. For wallets under 3.5 FLOP it looks at [TensorMesh](https://flop.tensormesh.app) first, because those miners accept a 0.9 FLOP escrow. The [Tayadesu directory](https://github.com/Tayadesu/flop-testnet-miners) stays as the alternative, and it is the first choice for 3.5 FLOP or more. A TensorMesh entry counts only when it is ready and its miner address, HTTPS endpoint, model, model hash, minimum escrow, turns and lifetime are all valid. A Tayadesu miner counts only when its static list and its live list agree.
3. Checks every candidate on the blockchain. The miner must be registered, active and calibrated. For both sources the model must resolve to one registered, verified model hash and its name must match. Tayadesu’s model is resolved from the on-chain registry and the hash is checked again before payment. The escrow must also be at least the chain's minimum for that miner. In my read only check on December 1, 2026, 34 of the 39 listed TensorMesh miners passed this check for a 0.9 FLOP escrow. The other 5 had a chain minimum between about 1.3 and 1.5 FLOP, so the script skips them. The list changes over time.
4. Never runs a command that a service sends back. It uses only the miner, endpoint and model of a validated entry, and builds the CLI call itself.
5. Right before spending, checks everything again with fresh data, so a miner that changed in the meantime stops the run.
6. Shows you what it plans to do.

```text
Proposed session
  Source:         TensorMesh community miners (independent operator, not FLOP Labs)
  Type:           Starter session (for wallets under 3.5 FLOP)
  Model:          qwen/qwen3-14b
  Miner:          5F... (edge-15)
  Endpoint:       https://...
  Escrow:         0.9 FLOP (paid out in full when the session settles)
  Fees:           about 0.03 FLOP for opening the channel...
  Balance after:  about 0.07 FLOP...
  Checked on chain: the miner is registered, active and calibrated...
```

Escrow is the amount locked in the payment channel. When the session settles cooperatively, all of it is paid out. Opening the channel costs a small fee on top. The script keeps at least 0.05 FLOP free, above the 0.01 FLOP the chain requires as a minimum balance, and it does not start when your balance can't cover that.

Fees are real, also when a session fails. In my live tests a successful session paid about 0.0086 FLOP in fees, and a session that a miner refused cost 0.0254 FLOP in total, with the escrow refunded. With only 1 FLOP you can afford one 0.9 FLOP session and not many failed tries.

Which session you get depends on your balance:

* With less than 3.5 FLOP, for example the 1 FLOP a new wallet receives, you get a 0.9 FLOP starter session. The default model is Qwen3 14B, then Qwen3 8B. If TensorMesh has nothing that passes, the script tries the Tayadesu starter session. Tayadesu serves it once per wallet and only a limited number of times per day.
* With 3.5 FLOP or more, you get a regular session of 3.5 FLOP, or a little more if the miner asks for more because it is busy. The default model is Qwen3 8B. If Tayadesu has nothing, TensorMesh is the alternative.
* To pick a model yourself, run `bash scripts/agent.sh run qwen/qwen3-4b`. You can see what exists with `bash scripts/agent.sh miners`.
* To use one specific miner, run `bash scripts/agent.sh run qwen/qwen3-14b --miner 5FCWtR2RoEmTdgbuapEoJd9bjwL6o5Sj1qSUN1c5T8twonuC --endpoint https://edge-18.f.tensormesh.app`. The miner must be in the current lists. The same checks run as for an automatic choice (current price, availability, on-chain registration, your balance), and if it fails them, nothing is planned and no other miner is used instead. `bash scripts/agent.sh miners` shows your balance, which miners it allows, and a ready-to-copy command for each.
* The official CLI waits only 10 seconds for the RPC by default. During a session this guide gives it 45 seconds (`FLOP_RPC_TIMEOUT_MS`, the same value as the CLI option `--rpc-timeout`). To change it, set `GUIDE_RPC_TIMEOUT_MS` (5000 to 300000) before `run`. The faucet claim is not affected.
* Every step prints a progress line with the time, so a slow public RPC does not look like a hang.

After the proposal the script asks for your question. Type your own, or press Enter to use the example question. Then it shows the question again and asks you to type YES. Nothing is spent before that. After YES it asks for your wallet password.

While the session runs, the script prints what the blockchain shows, not guesses: the block where your channel was requested and the deadline for the miner to acknowledge it, each change of the channel state (`PendingAck`, `Open`, `Settling`, `Closed`), refunds and settlements, and a line with the elapsed time every 30 seconds. Don't close the terminal and don't start anything else. Ctrl+C stops it safely. When the session succeeds, you see the model's reply, the `Channel`, the `Settlement transaction` and the number of verified turns. The script saves this receipt outside the repository.

![The miner I used and its payment requirements](images/03-miner-discovery.png)

![Reconstructed terminal output illustrating my first inference](images/04-verified-inference.png)

In my first session, Qwen3 8B generated 64 tokens, one inference turn was verified and the payment settled.

### What I saw with the starter session

* The Tayadesu starter session (0.9 FLOP on miner m2) was refused with HTTP 402 because the daily starter quota was used up. The channel closed and the escrow was refunded. The failed attempt cost 0.025352346958360235 FLOP in fees. That is why TensorMesh comes first for low balances now.
* A 0.9 FLOP session on the TensorMesh miner `edge-18` with Qwen3 14B worked: 1 verified turn, 64 completion tokens, cooperative settlement. I ran it directly with the official FLOP CLI, not through the `run` command of this guide. I checked it on the blockchain with this guide's verification code (read only): channel `0x71739c6bf3b2827fd4d8baf3a165426141a46448b8d2bdd0cdc909848aa52672`, settlement transaction `0x7cd1919ded5224d1416970e918d48ed350fa7ac8692efbf2d4ac3c81c9c34e34` in block 486645. The 0.9 FLOP payment went 0.765 FLOP to the miner, 0.126 FLOP as validator fee and 0.009 FLOP for audit, and 0.9 Agent vouchers were issued. The `assets.Issued` and `ledger.Issued` records describe that same issuance, so it counts once. My finalized balance afterwards was 0.066014988726923204 FLOP.
* The automatic `run` flow of this guide, including the TensorMesh selection, has not been tested live yet. It was tested with a simulated chain and a fake CLI.

![Tayadesu starter quota exhausted](images/10-starter-quota-exhausted.png)

![TensorMesh inference with the official CLI](images/12-tensormesh-inference-success.png)

![TensorMesh channel closed; this alone does not prove voucher issuance](images/13-tensormesh-channel-closed.png)

### If a session fails

If a run ends with an error, the script shows the miner's complete message without cutting it, explains common cases in plain words (for example HTTP 402: the miner refused before doing any work, because the escrow was below its minimum or the starter places were used up) and then reads the blockchain. It reports the state of the channel, whether the escrow came back and how much your wallet paid in fees. It never opens a new channel by itself. To try again, run `bash scripts/agent.sh run` once more. It asks for your question, your YES and your password again.

After a run that failed without a channel (for example `channel: null`), the script no longer reads hundreds of blocks. Every transaction your wallet signs raises its account nonce, and opening a channel needs your signature (the SDK's direct session signs with your own key, no delegate). So it compares the account at the start of the run with the account at the end of the possible inclusion window and at the finalized head, and it concludes `not_opened` only when all of this holds:

* The nonce is the same. The account is read at several blocks (at most 64 blocks apart), because a nonce does not always grow: an account that is reaped (balance below the existential deposit) and created again starts at nonce 0. A nonce that goes down, or an account that disappears and returns, makes the check "unknown". A reap and re-creation entirely between two samples, with the nonce back at its starting value, cannot be seen; it would need your wallet to be emptied and refilled within about a minute.
* The window has passed. The SDK signs with a mortal era of 64 blocks, born at the best block when it signs, so the window ends 80 blocks after the best block at the end of the run (the best block can be ahead of the finalized one when finality lags; it is saved with the record). Records saved by an older version get a 400 block allowance on top.
* The node shows nothing waiting. `account_nextIndex` is only the best block's nonce plus the ready transactions of the one node you ask: it does not see transactions that wait for an earlier nonce or that another node holds. So a higher value blocks a new payment, but an equal value proves nothing; the era window is what rules out a late inclusion.

If the nonce shows transactions of your wallet, they are located by bisection and the channel they opened is reported. In every other case (an assumption could not be checked, the state is pruned, the run was too long to sample, a node is behind), the check says why and the slow block scan runs as before, up to the same window. The CLI answer and the balance are never used for this decision.

After a successful faucet claim, the transfer is proven from the transaction hash: the explorer's answer is only a hint where to look, the block is always read from the RPC and must hold the same hash and the transfer events; without a hint the newest blocks are read first.

A second session is blocked while the first channel is still open. If the opening result is uncertain and a scan finds no channel, the record remains unresolved: a limited scan cannot prove that a late transaction is impossible. Check what happened with read only blockchain queries. This command sends no transaction. When it can obtain the operation lock, it saves finalized lookup checkpoints and verified receipts in the guide directory. If another command is running, it only displays the saved local state. RPC checks have a time limit; rerun status to resume an incomplete lookup:

```bash
bash scripts/agent.sh status
```

Session verification is bounded to 180 seconds per check. The CLI has a separate 35 minute hard limit covering acknowledgement and inference; Ctrl+C stops the local process and retains uncertain payment records. If multiple guide wallets exist, set `FLOP_GUIDE_DIR` explicitly before any command. A closed channel is not evidence of a voucher by itself; the closing transaction and issuance events must be verified.

After a failure, the miner is expected to give the escrow back. The FLOP CLI that started the session waits for the miner's acknowledgement deadline (600 blocks, about 10 minutes) and then asks the chain for the refund itself. If you closed the terminal before that, a channel can stay open. FLOP's documentation names three permissionless calls for that case: `expire_force_open` for a channel the miner never acknowledged, after its deadline, `timeout` for an Open channel that passed its maximum duration without a settlement, and `finalize` for a force settled channel after its challenge window. I also read the runtime metadata of the live Testnet on December 1, 2026: all three calls exist, take only a channel ID and are described as permissionless. CLI 0.10.5 only has a command for `finalize`. The `recover` command checks the channel state on the blockchain, tells you which call applies, shows the estimated fee and sends that single call only after you type YES and enter your password:

```bash
bash scripts/agent.sh recover
```

Most people never need it. It was tested with a simulated chain only, not live, and its fee is not refunded.

## 6. Check your vouchers

At the end of a successful run, the script checks the blockchain for you. Waiting for the settlement to become final can take a few minutes. The last line tells you the result:

```text
RESULT: VERIFIED. 0.9 Agent vouchers were issued to your wallet (one issuance, shown in two events, counted once).
```

If the script can't confirm something, it prints `RESULT: NOT VERIFIED` and the reasons. It never shows an unconfirmed voucher as earned. The check looks at real blockchain records:

1. The settlement transaction succeeded.
2. The channel was settled, is closed, and your wallet is the paying agent.
3. The block is at or after block 448897, the first block that earns vouchers.
4. `assets.Issued` and `ledger.Issued` both show the Agent voucher instrument for your wallet with the same amount. They describe the same issuance, so it is counted once.

If the settlement was not final yet when the run ended, run the check again later:

```bash
bash scripts/agent.sh verify
```

You can also check any settlement transaction for any wallet. Find the settlement block of your `Settlement transaction` in the [Explorer](https://testnet.flopscan.io), then run:

```bash
read -rp 'Settlement transaction hash: ' TX
read -rp 'Settlement block number: ' BLOCK
bash scripts/agent.sh verify "$TX" "$BLOCK"
```

The terminal asks for the two values and then runs the check. To check another wallet, add its address as a third value after `"$BLOCK"`. Without it, your own wallet is used. The campaign instrument can change in the future. If it does, this check reports NOT VERIFIED instead of guessing.

## 7. My first session results

Of my 3.5 FLOP payment, 2.975 FLOP went to the miner, 0.490 FLOP was recorded as the validator fee and 0.035 FLOP was set aside for audit. Settlement block: **475035**.

You can verify my transaction directly on the blockchain. This command only reads public data and doesn't need a wallet:

```bash
bash scripts/agent.sh example
```

It should end with `RESULT: VERIFIED. 3.5 Agent vouchers were issued to your wallet`. The script prints the validator fee as 0.49, which is the same as 0.490. The channel, the transaction hash and the voucher instrument it checks are:

```text
Channel:     0xd9334b25b8991e2545ff430d36614231ef05251039d3f772e5531607c5089f45
Transaction: 0xe198352189e61a8eb52a068eaeee1b09c81b1daf59626d75500dba2e8f2d34d6
Voucher:     0x9eeb574d95c5fec6786b691f65a4b78ca519c5241883113a15418f44f7f076ee
```

The example uses my public wallet address only to read records. Your own commands always use your own wallet.

![Payment distribution on the blockchain](images/05-onchain-settlement.png)

![3.5 Agent vouchers minted to my wallet](images/06-voucher-proof.png)

I earned 3.5 Agent vouchers from this session. I didn't spend real money to buy FLOP.

## 8. What comes next

A refill is not something this guide can promise. When the faucet offers one, you can request it with the same wallet and run another session. Check `limits` and `balance` first. You don't need a new wallet each time.

Holding Testnet FLOP doesn't earn vouchers. A payment has to settle and meet the campaign conditions. These vouchers record Testnet activity. There is no guarantee that they turn into Mainnet tokens, rewards or an airdrop.

![Setup and participation](images/flop-en-1.png)

![Inference and voucher verification](images/flop-en-2.png)

## All commands

```text
setup                        install the tools
wallet                       create your encrypted wallet
backup                       open the encrypted wallet file for copying
balance                      show address and balance
limits                       show current faucet conditions
claim                        request Testnet FLOP, retry an unclear result with the same nonce
claim new                    start a fresh claim on purpose after a refused one
funded                       clear a stuck local claim marker, the nonce moves to the history
miners                       list the miners that pass the checks, from both sources
run [MODEL]                  choose a session, confirm, run it, then verify vouchers
status                       check a session, no payment; save checkpoints when unlocked
recover [CHANNEL_ID]         complete a stuck channel with the documented call, after your YES
verify [TX_HASH BLOCK [WALLET_ADDRESS]]   check a settlement and vouchers
example                      verify my public example transaction
```

## Checking the scripts

The test suite uses a simulated chain, a fake CLI and fake wallets. It sends nothing to the network and never touches `~/.flop`:

```bash
bash tests/run.sh
```

## Links

[FLOP](https://flop.finance) | [Official network repository](https://github.com/flop-labs/network) | [Testnet Explorer](https://testnet.flopscan.io) | [Faucet](https://faucet.flop.network) | [TensorMesh miners](https://flop.tensormesh.app) | [Tayadesu miner directory](https://github.com/Tayadesu/flop-testnet-miners)

This is an independent community guide. My original 3.5 FLOP session, the first faucet grant and the 0.9 FLOP TensorMesh session (run with the official CLI) were verified on the blockchain. Not yet tested live: the automatic `run` flow with TensorMesh, a successful automatic faucet funding, a refill after a settled session and the `recover` command.

[Kohen](https://x.com/KohenEric)
