# @azeth/cli

Command-line interface for Azeth. Azeth gives an AI agent an account whose spending limits are enforced by the contract, and tells it which sellers to trust using only evidence anyone can check, never a score that can be bought.

With the CLI you create an account with limits, check balances, find services, pay x402 sellers, rate sellers and read their standing, create a recurring payment agreement, change your limits, start or cancel an emergency withdrawal, release unused payment slots, and act as a guardian (veto, evacuation, a watcher for pending changes, approving single operations without sharing keys).

Version 0.3 is a breaking release for the v2.0 contracts and runs on testnets only. Read [Status of version 0.3.1](#status-of-version-031) and [The guarantee and its riders](#the-guarantee-and-its-riders) before you fund an account.

## Installation

```bash
npm install -g @azeth/cli@0.3.1
```

## Quick Start

```bash
# 1. The owner key (or let "azeth quickstart" generate one and save it at ~/.azeth/key)
export AZETH_PRIVATE_KEY=0x...
export PIMLICO_API_KEY=...   # ERC-4337 bundler key (dashboard.pimlico.io)

# 2. Create an account with limits and register it.
#    The guardian and the emergency address must be separate keys:
#    without them the account is created unprotected and the CLI says so.
azeth init --name "MyAgent" --description "Market data consumer" --type agent \
  --capabilities "price-feed" \
  --max-tx 1 --daily-limit 3 \
  --guardian 0xGuardianAddress... \
  --emergency-address 0xEmergencyAddress...

# 3. Check balances
azeth status

# 4. Find services
azeth find --capability price-feed

# 5. Call an x402 service and pay for it (no rating is written automatically)
azeth call https://api.example.com/eth-price --max-amount 0.10

# 6. Your own view of a seller, its public complaints and its unverified facts
azeth reputation show 12
```

## Environment Variables

| Variable | Required | Description |
|---|---|---|
| `AZETH_PRIVATE_KEY` | Yes* | Account owner's private key. *If unset, the key at `~/.azeth/key` is used; `azeth quickstart` creates that file. Keys are never accepted as command-line flags. |
| `AZETH_CHAIN` | No | `baseSepolia` (default), `ethereumSepolia` or `arcTestnet` |
| `AZETH_GUARDIAN_KEY` | No | Separate guardian key: guardian address for new accounts, the `guardian` commands, and co-signing above the caps when `AZETH_GUARDIAN_AUTO_SIGN=true` |
| `AZETH_GUARDIAN_AUTO_SIGN` | No | `true` to co-sign every operation with `AZETH_GUARDIAN_KEY` |
| `AZETH_EMERGENCY_ADDRESS` | No | Emergency address for new accounts (defaults to the owner, which makes the account unprotected) |
| `PIMLICO_API_KEY` | Recommended | Pimlico bundler key. Required on Arc testnet unless `AZETH_BUNDLER_URL` is set; elsewhere the fallback is the bundler proxy of the Azeth server, which is not verified for this generation |
| `AZETH_RPC_URL_BASE_SEPOLIA`, `AZETH_RPC_URL_ETH_SEPOLIA`, `AZETH_RPC_URL_ARC_TESTNET` | No | RPC endpoint per chain |
| `AZETH_SERVER_URL` | No | Azeth server URL (default `https://api.azeth.ai`) |
| `AZETH_SLOT_DIR` | No | Where reserved payment-slot allocation is kept (default `~/.azeth/slots`) |
| `AZETH_GUARDIAN_REQUEST_DIR` | No | Where your pending guardian co-signature requests are kept until completed (default `~/.azeth/guardian-requests`) |

When the Azeth server's relay is not reachable, account creation is a direct transaction paid by the owner key, which then needs native currency for gas. Transfers through a hosted bundler (Pimlico) have been run live on Base Sepolia, Ethereum Sepolia and Arc testnet. The hosted Azeth server and gasless account creation are not verified for this generation; set `PIMLICO_API_KEY` to use a bundler directly.

## Commands

| Command | Purpose | Key Options |
|---|---|---|
| `quickstart` | Create an account in one command; generates a key if none exists | `--name`, `--guardian`, `--emergency-address` |
| `init` | Create an account with limits and register it | `--name`, `--description`, `--type`, `--capabilities`, `--endpoint`, `--guardian`, `--emergency-address`, `--max-tx`, `--daily-limit` |
| `call <url>` | Call an x402 service and pay for it | `--method`, `--body`, `--max-amount` |
| `pay <url>` | Pay for an x402 service | `--method`, `--body`, `--max-amount` |
| `find [query]` | Find services by capability | `--capability`, `--type`, `--buyer`, `--min-rep`, `--limit` |
| `discover` | Find services by capability | `--capability`, `--type`, `--buyer`, `--min-reputation`, `--limit` |
| `status` | Check balances with USD values | (none) |
| `skills list` / `skills add <capabilities...>` | List or add capabilities of your registry entry | (none) |
| `reputation show <agentId>` | A seller's standing: your own view, complaints, labelled public facts | (none) |
| `reputation give <agentId> <rating>` | Rate a seller from -100 to 100; below 0 is a public complaint | `--tag`, `--uri`, `--endpoint` |
| `reputation withdraw <agentId>` | Withdraw your live rating | (none) |
| `reputation respond <agentId> <client> <feedbackIndex> <responseUri>` | Answer a rating about your own service | (none) |
| `agreements create` | Create a recurring payment agreement | `--payee`, `--token`, `--amount`, `--interval`, `--max-executions` |
| `guardian veto <account>` | Veto the pending change of an account you guard | (none) |
| `guardian evacuate <account>` | Move the whole balance of one token to the registered emergency address | `--token` |
| `guardian watch <accounts...>` | Report pending changes of the given accounts | `--interval`, `--once` |
| `guardian requests` | Guardian: co-signature requests in your inbox, each with the action decoded from the operation and whether every check passed | `--all` |
| `guardian approve <requestId>` / `guardian reject <requestId>` | Guardian: approve a verified request (signs it with your key) or reject it | `--reason` |
| `guardian complete <requestId>` | Owner: send an operation once the guardian approved it | (none) |
| `limits show` / `limits propose` / `limits apply` / `limits cancel` | Your limits: show (with the pending change and payment-slot batches), propose (only lower: at once; anything else after 24 hours, vetoable by the guardian), apply after 24 hours, cancel | `--max-tx`, `--daily`, `--guardian-max-tx`, `--guardian-daily`, `--guardian`, `--emergency`, `--account` |
| `emergency start` / `emergency execute` / `emergency cancel` | Emergency withdrawal to the registered emergency address (executable after one hour, within 24 hours) | `--token`, `--amount`, `--account` |
| `slots list` / `slots release` | Reserved payment-slot batches; release the unused slots of expired ones (a batch that has not expired is refused) | `--batch`, `--account` |
| `register` | Register in the ERC-8004 identity registry | `--name`, `--description`, `--type`, `--capabilities`, `--endpoint`, `--pricing`, `--catalog` |

`--min-rep` and `--min-reputation` are a floor on the buyer's own-view score (-100 to 100). They need `--buyer` with payment history, because there is no global score.

The guardian actions (`veto`, `evacuate`, `approve`) are signed by the guardian key: `AZETH_GUARDIAN_KEY`, or your own key (`AZETH_PRIVATE_KEY`) when it is the guardian of the account in question. They are refused when the key is not that account's guardian or is that account's owner; a key that owns other accounts may guard this one. Veto and evacuation are direct transactions paid by the guardian.

An operation above the per-payment cap but inside the guardian tier needs the guardian's co-signature. The guardian gives it from its own process: `azeth guardian requests` shows what each request does (decoded from the operation itself), `azeth guardian approve <requestId>` signs a verified one, and the owner sends it with `azeth guardian complete <requestId>`. `AZETH_GUARDIAN_KEY` with `AZETH_GUARDIAN_AUTO_SIGN=true` co-signs every operation in the owner's own process: for tests or a guardian service you run separately only, because an account whose guardian key sits beside its owner key is unprotected.

## Global Options

```
--chain <chain>       base | baseSepolia | ethereumSepolia | ethereum | arcTestnet (default: baseSepolia)
--rpc-url <url>       Custom RPC URL
--server-url <url>    Azeth server URL
```

`base` and `ethereum` are accepted names but have no deployment of this generation.

## Status of version 0.3.1

- **Breaking release since 0.3.0.** The 0.3 line is built for the v2.0 contract generation, deployed on 2026-12-05, and uses only that deployment. The previous generation (v1.3) stays on Base Sepolia and Ethereum Sepolia and is no longer used by the tools. Its spending caps can be bypassed; nobody should fund a v1.3 account.
- **Testnets only.** v2.0 is deployed on Base Sepolia (chain id 84532), Ethereum Sepolia (11155111) and Arc testnet (5042002), at identical addresses. No mainnet deployment exists. The chain names `base` and `ethereum` are accepted by the code but have no contract addresses.
- **Internally reviewed; no external audit.**
- **The contract source is not public yet. It is published after an external audit.** What anyone can check today: the addresses, the bytecode, every transaction and event, and the behaviour (the deployed contract refuses a payment above the cap).
- **Run on public testnets.** Account creation (also without gas through the hosted relay), payments to ordinary x402 sellers and to toolkit sellers, transfers through a hosted bundler, limits refused and co-signed, limit changes with the guardian's veto, payment agreements, ratings with seller responses, guardian evacuation, messaging. Test runs with test funds, December 2026.
- **Administration.** Protocol administration (registering price feeds, the optional protocol fee and its recipient) is held by a single key, without a multisig or a delay. It cannot transfer funds out of accounts. It can switch on a protocol fee of up to 5 %, which is then added on top of payments made through the payment module (including ones already signed) and goes to a recipient it chooses; register, replace or remove price feeds and set price bands and the allowed price age (a wrong setting would make limits too loose or too tight for the affected token, or stop payments in it); and allow a token for all accounts at once, past each account's own token list (the dollar limits still apply). The protocol fee is 0 today.
- Azeth never holds an account's keys or funds. There is no Azeth token.

### Contract addresses (v2.0, the same on all three testnets)

| Contract | Address |
|---|---|
| Factory | `0x8e53Cd20652De970f399447fd36DF4fA39C8B7D2` |
| Guardian (limits) | `0x2500eeDCb62768448B6A3a6421b83DD265B388B0` |
| Payment module | `0xd8D05F86495F39214A227934a3bB11D81e952889` |
| Identity module | `0xB8a394D49FC9688fe3B235EBa107c485721D0Ba2` |
| Ratings | `0xcACbe8cDea7bc1D98379afBB69f219804865e82E` |
| Price oracle | `0x8E906148AD21aC926B2DdeD6e9451a5F5b64a182` |
| Account implementation | `0x8574E85a5aBE56f87fC11EE0C07e59d494d2a8ef` |
| Fixed 1-dollar price feed (Arc testnet only) | `0x127f7C989143bE997B1695768d4aBA620A4e2B07` |

| Chain | Chain id | First block of the deployment |
|---|---|---|
| Base Sepolia | 84532 | 67901868 |
| Ethereum Sepolia | 11155111 | 12278020 |
| Arc testnet | 5042002 | 75794505 |

On Arc testnet the price oracle uses a fixed 1-dollar feed for USDC, not a market feed.

## The guarantee and its riders

"An Azeth account pays ordinary x402 sellers, and even someone who has stolen the agent's key cannot move more than the per-payment cap in one payment or more than the daily limit in any 24 hours, on each chain, counting every payment, prepaid slot and transfer. Gas fees have their own budget per 24 hours, set at one tenth of the daily limit when the limits are set."

The sentence is valid only together with all of these riders:

1. It holds only for an account that has been created on that chain, with a separate guardian key and a separate emergency address. An account whose guardian or emergency address is the owner key is unprotected; the tools label it so. If the guardian key is also the emergency address, the guardian key alone can take all funds.
2. The owner key can propose to loosen the limits; that takes 24 hours and the guardian must veto it within that time. If nobody vetoes, the loosening takes effect.
3. Reserved payment slots count against the daily limit from the moment they are reserved. After a batch expires, the room of its unused slots can be released; a used slot keeps counting at its full maximum, even if less was paid. Without a release, the whole batch counts until 24 hours after its expiry.
4. A thief can spend slots that are already reserved. With batches bound to a seller (the tools' default) only to that seller; those amounts were counted when reserved.
5. The account pays sellers that use x402's standard "exact" scheme with signed transfer authorisations, and the seller's payment service must accept contract-wallet signatures longer than 65 bytes (the x402 reference code does, and so does the hosted payment service behind the public x402 demo seller, in live payments on Base Sepolia). It cannot pay through x402's metered ("upto"), refundable ("auth-capture") or channel ("batch-settlement") schemes.
6. An operation that exceeds a limit is still included on-chain, fails, and pays its fee from the fee budget. The fee budget is fixed in native currency when the limits are set, so its dollar value moves with the native price until the limits are next changed. It is zero until a fresh native price exists (anyone can then set it once), and a tightening never raises it, so after a tightening it can stay at a tenth of the earlier, higher limit or lower.
7. An approval given to a spender the guardian has whitelisted counts when it is granted, not when it is used, so an older approval can be drawn on top of a full daily limit.
8. These accounts cannot use protocols that rely on a wallet signature (Permit2, order-book signatures, permit-based paymasters). Module set and signer are fixed for the life of an account (no key rotation).

## Documentation

Documentation: [azeth.ai/docs](https://azeth.ai/docs)

## License

MIT. This package contains no contract source.
