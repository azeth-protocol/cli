# @azeth/cli

Command-line interface for Azeth. Azeth gives an AI agent an account whose spending limits are enforced by the contract, and tells it which sellers to trust using only evidence anyone can check, never a score that can be bought.

The agent's side creates an account with limits, pays x402 sellers, trades, rates sellers, asks for changes and starts the emergency exit. The human who guards the account judges and confirms on another device with `azeth guardian`.

Version 0.4 is a breaking release. It serves the new Azeth account only, whose contracts have been on Base Sepolia, Ethereum Sepolia and Arc testnet since 1 January 2027, and this package knows their addresses. No mainnet deployment; internally reviewed, no external audit. For accounts of generation v2.0 stay on version 0.3. Read [Status of version 0.4.0](#status-of-version-040).

## Installation

```bash
npm install -g @azeth/cli@0.4.0
```

## Quick start

Both keys sign the complete configuration of an account.

```bash
# On the agent's machine
export AZETH_PRIVATE_KEY=0x...
azeth init --guardian 0xGuardian --emergency-address 0xEmergency --max-tx 1 --daily-limit 3
#   writes azeth-creation-1a2b3c4d.json and sends nothing

# On the guardian's device: see everything in words, type the addresses again, sign
read -rs AZETH_GUARDIAN_KEY && export AZETH_GUARDIAN_KEY
azeth guardian sign-creation azeth-creation-1a2b3c4d.json

# On the agent's machine again
azeth init --request azeth-creation-1a2b3c4d.json --guardian-signature 0x... --via direct
azeth limits show
azeth pay https://api.example.com/eth-price --max-amount 0.10

# A higher limit takes both sides
azeth propose limits --daily 10          # agent
azeth guardian confirm                   # guardian
```

## Commands

| Command | Purpose |
|---|---|
| `init` / `quickstart` | Create an account in two steps. `quickstart` makes an owner key if there is none and takes the default limits |
| `limits show` | Keys, limits and their use, modules, warnings, open changes |
| `limits tighten` / `remove-token` / `remove-spender` | Tighter at once, without the guardian |
| `limits allowances` / `revoke` | Allowances somebody can still use; take one back |
| `propose limits` / `token` / `spender` / `module` / `remove-module` / `recipient` / `trading-settings` / `trading-time` / `resume-trading` / `reset-loss` / `owner` / `sign-as-new-owner` / `guardian` / `emergency-address` / `unfreeze` / `adopt-identity` | Ask the guardian for a change. Nothing changes until it is confirmed |
| `cosign request` / `list` / `complete` | One payment above the limits, with the guardian's signature |
| `exit start` / `status` / `all` / `token` | Emergency exit to the registered address, without the guardian |
| `slots list` / `release` | Reserved payment-slot batches |
| `status` | Balances with USD values, and warnings |
| `pay <url>` / `call <url>` | Pay an x402 service. `--paid-tx` shows a payment again that brought no answer, instead of paying twice. The key itself never pays |
| `find [query]` / `discover` | Find services by capability |
| `agreements create` / `execute` | Create a recurring payment agreement; trigger a payment that is due. `--regular-only` pays one regular amount at most |
| `reputation show` / `give` / `withdraw` / `respond` | A seller's standing; rate a seller; answer a rating |
| `register` / `skills list` | Entry in the ERC-8004 identity registry |
| `trade status` / `quote` / `run` / `halt` / `prepare` | Trade inside the limits of an account, see [below](#trading-inside-limits) |
| `order create` / `list` / `cancel` / `run` | Recurring and limit trades. They happen only when `order run` is called, for example by cron |

`--min-rep` of `find` and `--min-reputation` of `discover` are a floor on the buyer's own-view score (-100 to 100). They need `--buyer` with payment history, because there is no global score.

## The guardian's commands

Run them on a device of the guardian's own, never on the agent's machine.

| Command | Purpose |
|---|---|
| `guardian status` / `review` | The account, open changes and requests in words. No key needed |
| `guardian sign-creation <file>` | Sign the creation of an account |
| `guardian cosign <file>` | Sign one payment above the limits of the owner key |
| `guardian confirm [change or file]` | Confirm a change |
| `guardian freeze` | Stop everything at once |
| `guardian evacuate` | Send everything that is known to the registered emergency address, and name what is still there |
| `guardian cancel-exit` | Cancel an emergency exit. Possible once |
| `guardian accept` | Take over as the new guardian |

- **One profile, one account, one chain.** `--account` is kept after the first use; another account or chain is refused. More accounts need `--profile <name>`.
- **Its own endpoint.** `--rpc-url` is required on a mainnet. An endpoint of another chain is refused.
- **In words, with old and new values.** Also the address of a module, the hash of its code, whether it was reviewed, and the raw call. A call that cannot be put into words completely is refused.
- **Typed again.** A new key, guardian or address has to be typed in full, and warnings have to be named. For a new account or emergency address you are asked whether that address is kept apart from the agent's machine and exists on this chain. No flag answers instead, and without a terminal the commands refuse.
- **One confirmation, one proposal.** Each change can be confirmed for 72 hours, and the confirmation names that end. It never answers the same change filed again.
- **An evacuation takes what is known:** the native currency, the tokens this version knows on the chain, those on the account's list and those its trade module lists. Any other token stays there unless you name it with `--token`.
- **For a multisig** `--print` gives target, value and data for its own interface. An ordinary wallet or multisig shows such a call as unreadable data, because the contract source is not published yet. A signature for `freeze` or `evacuate` has no end: send it, or use it up at the contract.
- **Only the guardian's key.** `AZETH_GUARDIAN_KEY` is read by these commands and by no other. The owner key is refused.

## Options and variables

```
--chain <chain>       base | baseSepolia | ethereumSepolia | ethereum | arcTestnet | arcMainnet (default: AZETH_CHAIN, otherwise baseSepolia)
--rpc-url <url>       RPC endpoint
--server-url <url>    Azeth server URL
```

| Variable | Description |
|---|---|
| `AZETH_PRIVATE_KEY` | The owner key. If unset, the key at `~/.azeth/key` is used; `azeth quickstart` creates that file. Keys are never accepted as flags |
| `AZETH_GUARDIAN_KEY` | The guardian's key, for `azeth guardian` only. Set anywhere else it is ignored, with a warning |
| `AZETH_CHAIN` | Chain without `--chain` |
| `AZETH_CONTRACTS_FILE` | JSON file with the contracts per chain, only for a local copy of a chain or another deployment: `{ "baseSepolia": { "factory": "0x...", "limitsModule": "0x...", "guardianExecutor": "0x..." } }` |
| `AZETH_EMERGENCY_ADDRESS` | Emergency address for a new account |
| `PIMLICO_API_KEY` or `AZETH_BUNDLER_URL` | ERC-4337 bundler |
| `AZETH_RPC_URL_BASE_SEPOLIA`, `AZETH_RPC_URL_ETH_SEPOLIA`, `AZETH_RPC_URL_ARC_TESTNET`, `AZETH_RPC_URL_BASE`, `AZETH_RPC_URL_ETHEREUM`, `AZETH_RPC_URL_ARC` | RPC endpoint of one chain |
| `AZETH_TRADE_MODULE` | Address of the trade module, instead of `--module`, only for a local copy of a chain or another deployment |
| `AZETH_SERVER_URL` | Azeth server (default `https://api.azeth.ai`) |
| `AZETH_SLOT_DIR` | Where the use of payment slots is kept (default `~/.azeth/slots`) |
| `AZETH_ORDER_DIR` | Where orders are kept (default `~/.azeth/orders`), the same folder as for the MCP server |
| `AZETH_GUARDIAN_REQUEST_DIR` | Where open requests for the guardian's signature are listed (default `~/.azeth/guardian-requests`) |

## Trading inside limits

Status: on Base Sepolia, Ethereum Sepolia and Arc testnet since 1 January 2027, and run on Base Sepolia on a Kernel v3.1 account; by an Azeth account on local copies only. Internally reviewed; no external audit. On Base Sepolia the Uniswap pools have prices of their own: ETH costs several times what the price feed says. So buying ETH is refused there, and selling it works. On Arc testnet and Ethereum Sepolia no exchange is listed for quotes. The price feeds of testnet tokens are not on the list of this package: name them.

An account allows trades between a few tokens inside limits: a band below the price feeds, a volume for 24 hours and a total loss. An Azeth account trades by its own operations with its owner key; the guardian confirms the module and every change of its limits (`azeth propose module trading`). Any other ERC-7579 account (Kernel, Nexus, Safe with Safe7579, or another one) names a separate key, the agent: then `AZETH_PRIVATE_KEY` is that key, not a key of the account. `azeth trade prepare` prints the call that installs the module there, and with `--remove` the two calls that remove it. The account's own wallet has to sign them; the agent cannot.

"Someone who steals the agent key can only swap between the tokens the account allowed, no worse than its band from the price feed, up to its 24-hour volume, and cannot lose more than its total loss budget as measured by that feed." Conditions: the key has no other right on the account, its gas included; the price feeds are late at most, not wrong; what the two feeds of a trade are off at that moment comes on top; the allowed tokens are honest; none of them secures a loan of the account (a sale at a fair price can end in a liquidation that no limit here sees); nothing else judges the account by its own balance, such as an open order anybody may fill or a router that checks its minimum there; the account's own keys and other modules are trusted; the account can change everything at once, as long as it has gas for it. All limits hold per account and per chain, and what the agent bought is at the market's risk: no limit counts a later fall of its price.

What a stolen agent key can cost: price feeds are late, and a thief who waits for the right moment can take that difference without any shortfall. With a loss budget L, a volume per day V, a band B, a least loss per trade M (`--min-loss-bps`), and F for what the two feeds of a trade are off together at that moment: within one day at most the smaller of L and B x V, plus F x V; in total, until the account resets the loss, at most L + L x F / M. F is not the deviation at which a feed updates. In the 30 days to 24 December 2026 the largest step between two updates was 2.9 % (ETH) and 3.6 % (bitcoin) on Base, 3.2 % and 3.5 % on Arc, and at most 0.53 % for USDC and EURC. The tools calculate with these steps, or with the deviation where it is larger. In a crash a feed can be off by more. Every reset of the loss opens the budget again, for a thief too: before a reset, look at what used it up. `status` and `prepare` print the figures for the account's own limits. The steps are lower limits: the bitcoin feeds of Base and Arc were 3.9 % apart for two seconds in the same days.

Noise of the feeds uses up the loss budget in honest trades too. The budget allows at most L / M of volume; then the account has to reset the loss.

## Status of version 0.4.0

- **Deployed on three testnets.** The contracts of the new account have been on Base Sepolia, Ethereum Sepolia and Arc testnet since 1 January 2027, with the same addresses on each, and this package knows them. There is no mainnet deployment.
- **Run on Base Sepolia,** on 1 January 2027 with test keys and test money: an account created with both signatures; payments through two public bundlers (Pimlico and Candide); a payment above the limits refused, and one above the limit of the owner key made with both signatures; a payment to the public x402 demo seller `https://x402.org/protected`, settled by that seller's own payment service; a change of the limits with both keys; an emergency exit, carried out after its hour. The trade module on a Kernel v3.1 account: installed, a sale of ETH for USDC through Uniswap, a recurring order that traded once in two runs, a purchase far from the price feed and a trade above the volume of a day refused, stopped, removed.
- **Run on local copies of chains only:** the bridge, agreements, identity, ratings, a new owner key, evacuation, freeze, and trades by an Azeth account.
- **Internally reviewed; no external audit.** The contract source is not public yet. It is published after an external audit.
- **Not shown yet:** a paymaster with the new account, creation through the relay of the Azeth server, and a bridge transfer from its burn to its arrival.
- **Limits hold for one chain and one account.** They bound what a stolen owner key can take, not what an honest agent wastes. Slots that are reserved, allowances to approved spenders and trades have rules of their own; see the [reference](https://azeth.ai/docs).
- Azeth never holds an account's keys or funds. There is no Azeth token.

### What changed since 0.3

- Creation takes two steps and both keys. The owner key can no longer stand in for the guardian or the emergency address.
- The guardian has commands and a device of its own. `AZETH_GUARDIAN_AUTO_SIGN` and the commands `guardian veto`, `watch`, `requests`, `approve`, `reject` and `complete` are gone.
- No waiting time: tighter limits apply at once, everything else when the guardian confirms it (`propose` instead of `limits propose`, `apply` and `cancel`).
- `exit` replaces `emergency`, for all tokens at once.
- The owner key never pays an x402 seller from its own address. An account that was given to it later is named with `--account`.
- `AZETH_CHAIN` now works for every command. New: `cosign`, `agreements execute`, and trading by an Azeth account.

Version 0.3 keeps serving accounts of generation v2.0.

## Documentation

[azeth.ai/docs](https://azeth.ai/docs)

## License

MIT. This package contains no contract source.
