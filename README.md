# Kikko

Kikko is a wallet, vault and a whole post-quantum ecosystem on Stellar.

Every Stellar account today is protected by an Ed25519 key, and a large enough quantum computer could work that key out from the public address. A Kikko **vault** is a Soroban smart account that has no Ed25519 key at all: it only obeys **ML-DSA-65** signatures (NIST FIPS 204), checked on chain by the vault contract. Keys are made and kept in the browser, a relayer pays every network fee, and the vault itself enforces the rules: daily limits, agent keys, recovery and plans.

**Live on testnet: https://kikko-xi.vercel.app** · relayer: https://kikko-relayer.vercel.app/api/info

> Testnet only. Coins there have no value. Do not send real funds.

## Who it is for

- **People who hold money on Stellar** and want it to stay safe after quantum computers arrive, without learning anything new: no seed of an old key to protect, no XLM needed for fees, a passkey is enough to start.
- **People who want an AI assistant to handle payments** without handing it their wallet. Claude gets an agent key with limits the vault enforces on chain.
- **Teams and small businesses** that need a shared N-of-M treasury, signed records, repeating payments and payment links.
- **Stellar developers** who want a working, tested example of a custom account contract with post-quantum signatures, policy-checked agent keys and a gasless relayer.

## What it does

| | |
|---|---|
| **Post-quantum vault** | A custom account contract (`__check_auth`) that verifies ML-DSA-65 signatures through Stellar's ML-DSA host function. Deterministic address per key; restore from 24 words. |
| **No network fees** | The relayer adds the fee and submits. It cannot change, fake or replay what you signed: the signature covers the whole contract call, a nonce and a short expiry. |
| **Quick start with a passkey** | Fingerprint or face only. The phrase's entropy is sealed with a key from the passkey's PRF extension (AES-256-GCM) and stored on the vault, so the passkey alone restores it on a new device. |
| **Use it from Claude (MCP)** | Paste one link into Claude, press **Allow** in Kikko, done. 18 tools: balances, prices, history, send, payment links, swap, liquidity, repeating payments, price orders and x402 payments, all through an agent key with the limits you pick. A local MCP server is there too. |
| **Pay for a web page (x402)** | A page answers `402 Payment Required` with a price, the vault signs that exact transfer with ML-DSA-65, and the page opens. Anyone can try it at `#/x402`; Claude does the same within its limits. The relayer includes the x402 facilitator, so any server can charge Kikko vaults. |
| **Use it in other apps** | Any Stellar site can ask a vault to approve a contract call: it loads one file, Kikko opens in a small window, shows what would leave the vault, and signs only after you approve. See [Connect your app](#connect-your-app). |
| **Agent keys** | Separate ML-DSA keys with per-token limits per period, an allowed-recipient list, an expiry and revocation. They may transfer, swap, use the pools and run their own plans; every token that leaves is charged to the limit. |
| **Swap at the Chainlink price** | Swap between XLM, USDC and EURC in any direction. `pq-swap` is one pool per pair (XLM/USDC, EURC/USDC, EURC/XLM), priced by the Chainlink feed on Stellar and not by its reserves. Balances are valued at the same feed. |
| **Earn** | Add both coins of a pair to its pool and collect the 0.3% swap fee. Your share shows as **Earn** in the vault's balance and can be taken out any time. |
| **Repeating payments and price orders** | Stored in the vault; signed once by the owner; anyone (the relayer's keeper) may trigger them when due, and the vault pays only what was signed. |
| **Address book, payment links** | Pay saved contacts by name; share `#/pay/<vault>?token=USDC&amount=…` links. |
| **Daily limit and waiting period** | Choose how much can leave in a day. A larger send waits, for example 24 hours, and can be cancelled until then. Raising the limit waits too. |
| **Recovery that outranks a stolen key** | Trusted guardians can move the vault to a new key after a delay. Where two or more must agree, the vault locks as soon as they do and the old key can do nothing, not even stop them. Replacing or removing guardians waits, so they have time to act. Key rotation keeps the same address. |
| **N-of-M treasury, signed records** | A shared account where any N of M ML-DSA keys approve; document hashes signed on chain and verifiable by anyone without a wallet. |
| **Move in with everything** | Move a classic `G…` account into a vault in one approval, or a vault from an earlier deployment together with its pool share and daily limit. |
| **Withdraw without Kikko** | If the Kikko service is ever down, withdraw by paying the fee from any Stellar account. |

The app explains all of this in plain words and in technical detail under **How it works** (`#/how`), and **Use with Claude** (`#/claude`) walks through the Claude setup.

### Try x402 in a minute

1. Open https://kikko-xi.vercel.app/#/x402. The page shows a real `402 Payment Required` answer: 0.1 XLM or 0.01 USDC for a market report.
2. Choose **Make a vault and pay** (a passkey is enough), then **Get free test XLM**.
3. Press **Pay 0.1 XLM and open**. The report opens, with the link to the Stellar transaction your vault signed.

From a terminal: `curl -i https://kikko-relayer.vercel.app/x402/demo` shows the price; `npm run e2e:x402` pays it, tries to pay twice and tries to pay over an agent's limit. To charge for your own page, answer 402 with x402 version 2 (`exact` on `stellar:testnet`) and send the payment to `https://kikko-relayer.vercel.app/x402/verify` and `/settle`. This facilitator only takes payments from Kikko vaults, so every one it settles carries a post-quantum approval.

### Connect your app

Your site needs one file from the wallet, with no dependencies. It holds no key and pays no fee:

```js
import { KikkoWallet } from "https://kikko-xi.vercel.app/connect.js";

const kikko = new KikkoWallet();
const { address } = await kikko.getAddress(); // the vault, C…

// xdr: a transaction with one contract call. A vault cannot be its source, so any G… address will do.
const { hash } = await kikko.signAndSubmitTransaction(xdr);
```

**Try it:** https://kikko-relayer.vercel.app/dapp/ is an example app on another address than the wallet. It asks for a tip, for a swap, and for a key to the vault, which Kikko refuses. Its code is in `examples/dapp`.

- **The person sees what they sign.** The wallet lists every transfer, allowance and nested call from the authorization itself, never from the app's description, and shows the address of the site that asks.
- **Some things are never signed for an app:** calls on the vault itself (its key, limit, guardians, agent keys, code), on the factory, or in someone else's recovery. The daily limit holds as well: for the coins you set it on, the vault counts every transfer, allowance and burn an app asks for, nested ones too.
- **Methods:** those of [SEP-43](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0043.md): `getAddress`, `signTransaction`, `signAuthEntry`, `getNetwork`. The class also fits a wallet picker as a module. `signMessage` is always refused: a vault only signs contract calls.
- **To send the call yourself**, use `signTransaction`; you get it back with the vault's signature in it.

## What is post-quantum, and what is not

| Post-quantum (ML-DSA-65, or AES-256-GCM for encryption) | Still classical |
|---|---|
| Vault owners, agent keys, guardians, treasuries, signed records | Stellar's own transaction source accounts: every transaction's fee is paid by an Ed25519 account. Kikko's hold fee money only and have no rights in any contract. |
| x402 payments, and the vault the example page is paid to | Stellar's validators, the issuers of USDC and EURC, the Chainlink feed, HTTPS |
| The admin that can offer new vault code (2 of 3 keys) | A normal `G…` wallet you deposit from, or pay the fee with when you withdraw without Kikko |

### Who can change the vault code

- The factory's admin is a `pq-treasury` multisig the factory created itself: **2 of 3 ML-DSA-65 keys**, none of them on a server. The factory refuses an admin that is not such a multisig, or whose threshold is below two.
- New code, or a new admin, is **announced on chain and waits 24 hours** (`propose_change`, then `finish_change`). The admin can cancel it until then; nobody can shorten the wait.
- An existing vault changes only when its owner signs **`upgrade(wasm_hash)`**, which names one exact version. The wallet also checks that hash against the ones it was built with, for updates and for new vaults.
- **The relayer's key only pays fees.** Whoever stole it would get the XLM set aside for fees. Claude's tokens are sealed with a separate random secret (`CLAUDE_TOKEN_SECRET`).

### What the parts check about each other

No part has to trust the one before it:

- **The wallet does not trust the relayer.** Before it signs, it checks that the transaction it was handed holds exactly one authorization, for exactly the action on screen, on the vault and contracts it was built with. A treasury is read from Stellar itself, not from the relayer's answer, before the wallet calls it one.
- **The agent does not either.** Claude's connector and the local MCP server run the same check before the agent key signs.
- **An answer that got lost is not called a failure.** If a signed payment was sent and no answer came back, the wallet and Claude say it may have gone through, so nobody pays twice.
- **The wallet does not trust the site that asks.** A request is read from the call itself and simulated on Stellar before it is shown, and a click that was meant for the page behind the window does not count as an approval.
- **The relayer only pays for Kikko.** It takes a fixed list of actions, plus calls to other contracts that a Kikko vault has signed and that work in a simulation. It caps the fee it will pay, limits requests per address, and settles an x402 payment once. Addresses it is asked to fetch must be public ones, and it connects to the address it checked.
- **The wallet locks itself** after 15 minutes without use, and the site is served with a strict content security policy that cannot be framed by other pages.

## Architecture

```
 Browser wallet (React)            Relayer (Node, Express)               Stellar testnet (Soroban)
 ─────────────────────             ──────────────────────               ──────────────────────────
 24 words / passkey                allowlist of Kikko actions           pq-factory   deploy, index, migrate
   → ML-DSA-65 key       ──sign──▶ simulate, set resources   ──tx──▶    pq-account   the vault: owner, agents,
 encrypted keystore                pool of fee-paying accounts                       limits, recovery, plans
 checks every auth entry           keeper for plans, prices             pq-treasury  N-of-M account
                                                                       pq-records   document hashes
 Claude ─▶ /mcp (OAuth) or local MCP ─(agent key signs)──▶ relayer   pq-swap      pools at Chainlink prices
```

| Folder | What it is |
|---|---|
| `contracts/` | Five Soroban contracts in Rust (`pq-account`, `pq-factory`, `pq-treasury`, `pq-records`, `pq-swap`) with their tests. |
| `packages/sdk` | Shared TypeScript: key derivation, ML-DSA signing, auth entries, agent key format, relayer client. |
| `relayer/` | The fee-paying service: builds and submits transactions, collects treasury approvals, runs the plans keeper and serves prices. Deployed on Vercel; a job in its Postgres database wakes the keeper every minute (`relayer/db/keeper-cron.sql`). |
| `app/` | The wallet (React 19 + Vite). Deployed on Vercel. |
| `mcp/` | The MCP server that lets Claude use a vault through an agent key. |
| `examples/agent` | A small program that pays for tasks on its own with an agent key. |
| `examples/dapp` | A small site that lets people use their vault, through `connect.js`. |
| `scripts/` | Deploy, release new vault code, the local demo and end-to-end checks against testnet. |
| `deployments/testnet.json` | Contract IDs and settings the relayer and app read. |
| `vercel.json` | The security headers the wallet is served with. |

## On Stellar testnet

| Contract | ID |
|---|---|
| Factory (`pq-factory`) | [`CCPWWDH7N6Q6O2HNHODP4DKAKLN46DQFYY4S4LN23FUJ3OYDZUMN7PY3`](https://stellar.expert/explorer/testnet/contract/CCPWWDH7N6Q6O2HNHODP4DKAKLN46DQFYY4S4LN23FUJ3OYDZUMN7PY3) |
| Factory admin (`pq-treasury`, 2 of 3 ML-DSA-65 keys, 24 h wait) | [`CAFUWZJGDQJEMVBTDZG2HUMUBCLB4B6K7KYAUWENGC3EOE4BFTCL3DB7`](https://stellar.expert/explorer/testnet/contract/CAFUWZJGDQJEMVBTDZG2HUMUBCLB4B6K7KYAUWENGC3EOE4BFTCL3DB7) |
| Kikko's own vault (x402 payments, starting liquidity) | [`CBDPZ6IEVTY26ZGJNCEOWEHW5DLKN477FSNIQ565ADH62MRH42UXVFU4`](https://stellar.expert/explorer/testnet/contract/CBDPZ6IEVTY26ZGJNCEOWEHW5DLKN477FSNIQ565ADH62MRH42UXVFU4) |
| XLM/USDC pool (`pq-swap`) | [`CCD5WRXTCU3EIZG42ST65LCA6BHAECQO7V7F5M77G6VLF2CVYWHWUEME`](https://stellar.expert/explorer/testnet/contract/CCD5WRXTCU3EIZG42ST65LCA6BHAECQO7V7F5M77G6VLF2CVYWHWUEME) |
| EURC/USDC pool (`pq-swap`) | [`CCWPOKZRTRNOEZFZTTWALXBOJL3DKHXMX3CNFFCH4U2PVQGTPO7J4NTV`](https://stellar.expert/explorer/testnet/contract/CCWPOKZRTRNOEZFZTTWALXBOJL3DKHXMX3CNFFCH4U2PVQGTPO7J4NTV) |
| EURC/XLM pool (`pq-swap`) | [`CBTEXXPTHOUE6PRCPRXB25RMJ4QOD2JLCPVEK26LJ7ICKTVZKBBNKRBI`](https://stellar.expert/explorer/testnet/contract/CBTEXXPTHOUE6PRCPRXB25RMJ4QOD2JLCPVEK26LJ7ICKTVZKBBNKRBI) |
| Signed records (`pq-records`) | [`CB5OCS7YYKY47CJAMNDXJYRBIYWHGXNC5M2SWVZQZA7FBMHDH65OFZPT`](https://stellar.expert/explorer/testnet/contract/CB5OCS7YYKY47CJAMNDXJYRBIYWHGXNC5M2SWVZQZA7FBMHDH65OFZPT) |
| Vault code (`pq-account` wasm hash) | `c09377c5a8a450bc83e718fe3fc81f3a12b83a49cb3b4cbc05a05cdbf97f5e45` |
| Treasury code (`pq-treasury` wasm hash) | `b7b3f011a23a2ddc7c16bb033c297400dfb8f47c816dfd2e7246bbadcf7c7435` |
| Chainlink price feed used by the pools | `CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4` |
| Tokens | XLM `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` · USDC `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` · EURC `CCUUDM434BMZMYWYDITHFXHDMIVTGGD6T2I5UKNX5BSLXLW7HVR4MCGZ` |
| A demo vault used by an agent key | [`CB2YYZRAZ4FTNFK7JNMBVN3WKQCDYG6XUKQIJOTKXQH2M7URLX3IAMO7`](https://stellar.expert/explorer/testnet/contract/CB2YYZRAZ4FTNFK7JNMBVN3WKQCDYG6XUKQIJOTKXQH2M7URLX3IAMO7) |

Some transactions from the end-to-end runs:

| What happened | Transaction |
|---|---|
| A vault pays for a web page with x402, signed by its owner | [`c89d3f1aa363d35ef6049849aa3075e2ce3b1149c8e067ee48e9f7249ec090e5`](https://stellar.expert/explorer/testnet/tx/c89d3f1aa363d35ef6049849aa3075e2ce3b1149c8e067ee48e9f7249ec090e5) |
| An agent key pays for the same page, within its limit | [`27c72eafc94c0cce0aa7bd1e991dbaebce21e3b983f1f5c3d2ede409fd789e99`](https://stellar.expert/explorer/testnet/tx/27c72eafc94c0cce0aa7bd1e991dbaebce21e3b983f1f5c3d2ede409fd789e99) |
| An agent key swaps XLM for USDC, signed with ML-DSA through the MCP server | [`a119c25684156bbdda279f921704e1c6fd9b67172605deaafdf64b8a7286cac2`](https://stellar.expert/explorer/testnet/tx/a119c25684156bbdda279f921704e1c6fd9b67172605deaafdf64b8a7286cac2) |
| The agent adds liquidity to the pool | [`fcbaf0255cab3506e6f87cb90c5f67d74721ad59182cc1370107e14a9a7b861b`](https://stellar.expert/explorer/testnet/tx/fcbaf0255cab3506e6f87cb90c5f67d74721ad59182cc1370107e14a9a7b861b) |
| The keeper pays an agent's repeating payment, charged to its limit | [`6892ca22a3b7b3ff30b94fedcd1d2afdaf93ba9cedc832381ef38ab5abe07710`](https://stellar.expert/explorer/testnet/tx/6892ca22a3b7b3ff30b94fedcd1d2afdaf93ba9cedc832381ef38ab5abe07710) |
| The keeper fills a price order | [`6a6277df6599f9af664f4eaa4b87dc10d53bfae15a4600813fbf9cffcea7fb88`](https://stellar.expert/explorer/testnet/tx/6a6277df6599f9af664f4eaa4b87dc10d53bfae15a4600813fbf9cffcea7fb88) |
| A vault swaps 50 XLM for EURC at the Chainlink price | [`c7820beae1fba26ad58187989d1186a5118fa6221ba8c921232fb91d944be4e9`](https://stellar.expert/explorer/testnet/tx/c7820beae1fba26ad58187989d1186a5118fa6221ba8c921232fb91d944be4e9) |
| A vault swaps EURC for USDC at the Chainlink price | [`ceeca604bf37c297b0b1b6991f5fbf2df0bcf1f944529650ea42a7062e551d1d`](https://stellar.expert/explorer/testnet/tx/ceeca604bf37c297b0b1b6991f5fbf2df0bcf1f944529650ea42a7062e551d1d) |
| A vault swaps in a pool from the example app, approved in Kikko's window | [`4cb4d8894e893f5a1602bb91b09bf009b0e0e46daa8a084afc10699634f78082`](https://stellar.expert/explorer/testnet/tx/4cb4d8894e893f5a1602bb91b09bf009b0e0e46daa8a084afc10699634f78082) |
| A vault buys EURC on a public testnet exchange that Kikko did not write | [`1b840da6e52aa0c71ac8f58b4fd2547af19a83058022113ade75000ad86c79ec`](https://stellar.expert/explorer/testnet/tx/1b840da6e52aa0c71ac8f58b4fd2547af19a83058022113ade75000ad86c79ec) |
| The owner updates the vault to new account code | [`0ba36df5d29c0c595e61155db7a20dd40029e7726e342545320f863754631c1c`](https://stellar.expert/explorer/testnet/tx/0ba36df5d29c0c595e61155db7a20dd40029e7726e342545320f863754631c1c) |

## How to run

**Easiest:** open https://kikko-xi.vercel.app and choose **Quick start with a passkey** (or **Create a vault**). To get test coins, open **x402 pay** and choose **Get free test XLM**, or open **Deposit** and move a normal testnet account in with one approval.

**Locally, one command.** You need git and [Node.js](https://nodejs.org) 22.9 or newer; nothing else, and no account or key.

```bash
git clone https://github.com/FatihX1X/Kikko.git
cd Kikko
npm install
npm run demo
```

Wait for `Kikko is ready` (up to a minute the first time), then open http://localhost:5173. If a port is taken the demo uses the next free one and says so. Ctrl+C stops everything.

The demo uses the contracts already deployed on testnet, so nothing is compiled or deployed. On the first run it creates a testnet fee-paying key in `relayer/.env` (funded by friendbot; the file is git-ignored) and starts the relayer on http://localhost:8787 and the example app on http://localhost:5180/dapp/ next to the wallet.

**What to try first**, here or on the live site:

1. **Create a vault**, or **Quick start with a passkey**. It takes about 20 seconds.
2. **x402 pay → Get free test XLM** puts 10,000 test XLM in the vault. Pay for the page there with 0.1 XLM and it opens.
3. **Swap** some XLM for USDC or EURC. The EURC pools are small: they are marked **Low liquidity** and show how much they can swap at once.
4. **Send** a little to another address, or set a repeating payment under **Plans**. Each one shows its transaction on the explorer.
5. **Connect apps** (at the bottom of the page) **→ Open the example app**: another site asks your vault for a tip, a swap and a key of its own.
6. **Claude** connects Claude to the vault with a limit you choose. The one-link way needs a public address, so on a local copy take **Advanced: run the Kikko MCP server on your own computer** on that page.

### Settings

No secret is needed to run the demo. These are the environment variables the parts read:

| Variable | Where | Meaning |
|---|---|---|
| `RELAYER_SECRET` | `relayer/.env` | Testnet secret of the main fee payer. `npm run demo` writes one; see `relayer/.env.example`. |
| `RELAYER_PAYERS` | `relayer/.env` | How many fee-paying accounts to derive and run in parallel (default 4). |
| `PORT` | `relayer/.env` | Relayer port (default 8787). |
| `VITE_RELAYER_URL` | `app/.env.local` | The relayer the wallet talks to (default `http://localhost:8787`). |
| `VITE_DEMO_APP_URL` | `app/.env.local` | Where **Open the example app** leads (default: `/dapp/` on the relayer). |
| `VITE_WALLET_URL` | `examples/dapp/.env.local` | The wallet the example app opens (default `https://kikko-xi.vercel.app`). |
| `CLAUDE_TOKEN_SECRET` | `relayer/.env` | Seals the tokens Claude keeps; at least 32 random bytes, base64url, and not the relayer's key. `npm run demo` writes one. Without it a hosted relayer turns the one-link connector off. |
| `KIKKO_ADMIN_KEYS` | `release`, `deploy:testnet` | Folder with the admin key files (default `.keys/`, git-ignored). |
| `RELEASE_DELAY_HOURS` | `deploy:testnet` | How long a change of the vault code waits (default 24); fixed for the factory's life. |
| `KIKKO_AGENT_KEY` | MCP server | The agent key text from the app (`kikko-agent-1:…`). Or `KIKKO_AGENT_KEY_FILE` with a file that holds it. |
| `KIKKO_RELAYER_URL` | MCP server, agent example | Relayer for the agent (default `https://kikko-relayer.vercel.app`). |
| `KIKKO_APP_URL` | MCP server | Wallet address used in payment links (default `https://kikko-xi.vercel.app`). |
| `KIKKO_CONTACTS_FILE` | MCP server | Optional JSON `{"Mom": "G…"}` so Claude can pay by name. |
| `KIKKO_APP_URL` | `relayer` | Where the one-link sign-in sends people to press Allow (default `https://kikko-xi.vercel.app`, or `http://localhost:5173` when run locally). |
| `KIKKO_RELAYER_PUBLIC_URL` | `relayer` | The relayer's public address, if it differs from the one requests arrive at. |

### Use your vault from Claude

**With one link (claude.ai, Claude Desktop, Claude mobile):**

1. In Claude open **Settings → Connectors → Add custom connector**.
2. Name it **Kikko** and paste `https://kikko-relayer.vercel.app/mcp`. Leave the OAuth fields empty.
3. Press **Connect**. Kikko opens: unlock your vault, choose how much Claude may spend per day, week or month and for how long, and press **Allow**.
4. Ask: "How much is my vault worth?", "Pay Mom 20 USDC", "Swap 50 XLM to USDC", "Send Ali 10 USDC every week, four times", "Sell 100 XLM when it reaches 0.15". Keep Kikko's payment tools on **Needs approval** so Claude asks before it moves money.

Claude Code: `claude mcp add --transport http kikko https://kikko-relayer.vercel.app/mcp`, then `/mcp` to sign in.

How it works: the relayer is an OAuth 2.1 server with dynamic client registration and PKCE. **Allow** adds a new agent key to your vault on chain with the limits you chose; the key is sealed (AES-256-GCM) inside the token Claude keeps, so nothing is stored on the server. The relayer opens it for each request and signs with it, and the vault contract still refuses anything outside the key's policy. To disconnect, remove the key in **Settings → Agent keys**; it stops working at once.

**Or run the MCP server yourself**, so the agent key never leaves your computer:

1. In the wallet, open **Settings → Agent keys**, create a key with the limits you want (tick **Also let it swap and use the pools** if Claude should trade) and copy it.
2. Clone this repository and run `npm install` (above).
3. Claude Code:

   ```bash
   claude mcp add kikko --scope user --env KIKKO_AGENT_KEY=kikko-agent-1:… -- node /path/to/Kikko/mcp/kikko-mcp.mjs
   ```

   Claude Desktop (`claude_desktop_config.json`):

   ```json
   { "mcpServers": { "kikko": { "command": "node", "args": ["/path/to/Kikko/mcp/kikko-mcp.mjs"],
       "env": { "KIKKO_AGENT_KEY": "kikko-agent-1:…" } } } }
   ```

The **Use with Claude** page in the app (`#/claude`) shows both ways and fills in your key and folder for the local one.

### Tests and checks

```bash
npm test             # SDK, relayer, wallet, agent example, MCP server and contracts (these need Rust; skipped without it)
npm run e2e          # testnet: create, migrate, send, rotate, recover, agents, treasury, records, swaps in all three pairs, security
npm run e2e:plans    # testnet: EURC, repeating payment by the keeper, price orders, withdraw without the relayer
npm run e2e:agent    # testnet: everything an agent key can do, through the MCP tools as Claude calls them
npm run agent:setup  # testnet: makes a vault with some XLM and an agent key for it (examples/agent/.env), for the next line
npm run e2e:mcp      # starts the MCP server like Claude does and calls its tools
npm run e2e:x402     # testnet: pay for a page with x402 as owner and as agent; double and over-limit payments refused
npm run e2e:apps     # testnet: another app asks for a payment, a swap and more; what must be refused is refused
npm run e2e:release  # testnet: who can change the vault code, on a throwaway factory it deploys itself (no relayer needed)
npm run e2e:connect  # testnet: the one-link sign-in as Claude does it, then pays within and over the limit
```

`npm test` runs 326 tests in TypeScript and 109 contract tests. The `e2e` scripts use real testnet transactions and need `npm run demo` running in another terminal; run them one at a time (the main one takes about ten minutes). The contract tests need only [Rust](https://rustup.rs) 1.92 or newer; the compiled contracts they load are in `contracts/wasm`, the same ones as on testnet. Building the contracts yourself also needs the `wasm32v1-none` target and the Stellar CLI 30 or newer (`npm run build:contracts`). To deploy your own copy: `npm run deploy:testnet`, then `npm run deploy:swap` (one pool for each pair); `npm run house:vault` makes the vault that x402 payments go to and that owns the pools' starting liquidity. New vault code: `npm run release -- propose`, wait a day, `npm run release -- finish` (`-- status` shows what is waiting). Deploying makes three admin key files in `.keys/`: keep each in a different place.

## Development history

| Date | What was committed |
|---|---|
| 15 Dec 2026 | The post-quantum vault: contracts, SDK, relayer and wallet, running on Vercel. Agent keys. Treasuries, signed records, file verification and the how-it-works guide. The paper-and-ink design. |
| 16 Dec 2026 | XLM/USDC swaps inside the vault, payment request links, choosing how much to move from an old account. |
| 17 Dec 2026 | Swaps priced from an on-chain price feed, and a pool anyone can join. |
| 18 Dec 2026 | Waiting period for large sends, recovery by trusted people, passkey unlock. New home, settings and welcome screens. |
| 20 Dec 2026 | Repeating payments, price orders, EURC, address book, sending without the relayer. The MCP server, agent keys that can swap, and connecting Claude with one link. README and `npm run demo`. |
| 21 Dec 2026 | Shared Postgres storage for the relayer. x402 payments, for people and for Claude. |
| 23 Dec 2026 | Guardians outrank a stolen key. Vault code behind 2 of 3 post-quantum keys and a day's wait; the relayer key loses its last rights. The x402 page. Pool share shown as Earn, and moving it and the daily limit to a new vault. |
| 24 Dec 2026 | A security review of every part and its fixes (see [What the parts check about each other](#what-the-parts-check-about-each-other)), auto-lock, security headers, plans checked every minute, and a landing page with all of the above. EURC/USDC and EURC/XLM pools, for swaps, liquidity, price orders and Claude. |
| 25 Dec 2026 | The vault code that keeps the daily limit's count, in use for every new vault. Small pools marked **Low liquidity**. `npm run demo` and `npm test` made ready for a fresh clone. Using a vault in other apps: `connect.js`, the approval window and an example app. More EURC in both EURC pools. |

## What is unfinished or limited

Being honest about the edges:

- **Testnet only.** Nothing has been audited. Contract IDs above can change after a testnet reset.
- **Repeating payments and price orders run within about a minute of being due**, not to the second. The database wakes the relayer's keeper every minute; if Kikko is down they wait, and anyone may trigger a due plan.
- **The pools' liquidity is small** and comes from Kikko's own vault. A pool cannot pay out more than it holds, so a larger swap is refused; the wallet marks a small pool **Low liquidity** and says how much it can swap at once. **Test EURC is scarce on testnet:** we collected what we could, and each of the two EURC pools held about 42 EURC on 25 December 2026. When trying EURC swaps, keep to about ten EURC at a time so that the next person has some too; XLM/USDC has far more room. Prices come from the Chainlink feed on testnet and trading stops if it is older than 25 hours.
- **With the one-link connector the relayer signs with Claude's agent key** (it is sealed in Claude's token and never stored). The vault's limits still hold, but if you want the key to stay on your computer, use the local MCP server, which runs from a clone (`node mcp/kikko-mcp.mjs`) and is not published as a package yet.
- **An app has to add Kikko, and accept `C…` accounts.** Sites that only know regular `G…` accounts cannot use a vault. Only contract calls can be approved, not Stellar's classic operations, and the browser must allow the Kikko window to open.
- **Not everything is post-quantum.** Stellar itself still needs an Ed25519 account to pay for each transaction, and Kikko relies on validators, issuers and a price feed that use classical keys. See [What is post-quantum, and what is not](#what-is-post-quantum-and-what-is-not).
- **The three admin keys start on one computer**, the one that deploys. They only protect what they should once each is kept in a different place.
- **The daily limit's count could be reset in older vaults.** In vault code `26019c8a…`, setting the same limit again cleared what was already counted that day, so a stolen key could send the allowance more than once. Fixed in `c09377c5…`, which every new vault gets since 25 December 2026, 12:08 UTC; vaults opened before then need one tap on **Update vault**.
- **`npm install` reports known issues** in packages below the library that connects a regular Stellar wallet (used to move an old account in). The SDK, the relayer and the MCP server have none, by `npm audit` on 25 December 2026.
- **Vaults from an earlier deployment** stay on Stellar with their old rules. The wallet opens a new vault for the same key and offers to move the funds, including a share of the swap pool; a daily limit does not hold the move back but comes along to the new vault, which gets the same limit first; agents and guardians have to be set up again.
- **Vaults made before an update keep their old code** until the owner taps **Update vault**; new agent powers need the current code.
- **A stolen owner key is only shut out by guardians.** The daily limit slows a thief down; two or more guardians who agree lock the vault and replace the key. Without guardians, or with a threshold of 1, whoever holds the key can keep using it. Enough guardians acting together can take the vault, so choose them with care. Guardians have to act before a removal the thief asked for takes effect.
- **Passkeys depend on the browser:** the PRF extension is needed (recent Chrome, Edge and Safari have it; some password managers do not).
- **The relayer is one service.** It cannot move your money or change the vault code, but it can refuse or delay requests, and if it is down you need **Withdraw without Kikko**, which asks you to pay the fee yourself.
- ML-DSA signatures are 3,309 bytes, so transactions cost more than Ed25519 ones; the relayer absorbs this.

## License

MIT, see [LICENSE](LICENSE).
