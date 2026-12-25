import { useState, type ReactNode } from "react";
import { useApp } from "../state";
import { BackLink, Button, ExplorerLink, Icon, Page, type IconName } from "../components/ui";

type Mode = "simple" | "detailed";

/* ------------------------------------------------------------------ */
/* Small building blocks                                               */
/* ------------------------------------------------------------------ */

function Step({ n, icon, title, children }: { n: number; icon: IconName; title: string; children: ReactNode }) {
  return (
    <li className="hiw-step">
      <span className="hiw-step-n">{n}</span>
      <span className="hiw-step-icon">
        <Icon name={icon} size={20} />
      </span>
      <strong>{title}</strong>
      <p>{children}</p>
    </li>
  );
}

function Feature({ icon, title, children }: { icon: IconName; title: string; children: ReactNode }) {
  return (
    <div className="hiw-feature">
      <span className="hiw-feature-icon">
        <Icon name={icon} size={18} />
      </span>
      <div>
        <strong>{title}</strong>
        <p>{children}</p>
      </div>
    </div>
  );
}

function Qa({ q, children }: { q: string; children: ReactNode }) {
  return (
    <details className="hiw-qa">
      <summary>{q}</summary>
      <div>{children}</div>
    </details>
  );
}

function Section({ id, n, title, children }: { id: string; n: string; title: string; children: ReactNode }) {
  return (
    <section className="panel hiw-section" id={id} aria-labelledby={`${id}-title`}>
      <div className="hiw-section-head">
        <span className="hiw-section-n">{n}</span>
        <h3 id={`${id}-title`}>{title}</h3>
      </div>
      {children}
    </section>
  );
}

function Flow({ items }: { items: { label: string; sub?: string }[] }) {
  return (
    <ol className="hiw-flow">
      {items.map((it, i) => (
        <li key={i}>
          <span className="hiw-flow-box">
            <span>{it.label}</span>
            {it.sub && <small>{it.sub}</small>}
          </span>
        </li>
      ))}
    </ol>
  );
}

/* ------------------------------------------------------------------ */
/* The simple version                                                  */
/* ------------------------------------------------------------------ */

function Simple({ onDetailed }: { onDetailed: () => void }) {
  return (
    <div className="stack hiw-body">
      <ol className="hiw-steps">
        <Step n={1} icon="key" title="You get 24 words">
          Kikko writes a recovery phrase for you. From those words your browser makes a secret key. The key
          never leaves your device.
        </Step>
        <Step n={2} icon="shield" title="You get a vault">
          A vault is your account on Stellar. It is a small program that only obeys your key, and no other
          key exists for it.
        </Step>
        <Step n={3} icon="deposit" title="You put money in">
          Send XLM, USDC or EURC from any Stellar wallet, or move a whole existing account into your vault in
          one step. Or skip the 24 words entirely and start with your fingerprint or face.
        </Step>
        <Step n={4} icon="send" title="You approve, we pay the fee">
          When you send, your browser signs the payment. Our service pays the network fee and passes it on.
          It cannot change or fake it.
        </Step>
      </ol>

      <div className="panel stack">
        <h3>Why does this matter?</h3>
        <p className="muted">
          Almost every wallet today, on Stellar and elsewhere, is protected by a kind of math that a large
          quantum computer could break. Your public address is visible to everyone, and from it such a
          computer could work out the secret key and empty the account.
        </p>
        <p className="muted">
          Kikko uses <b>ML-DSA</b>, a newer signature method chosen by the US standards body NIST (FIPS 204)
          exactly because quantum computers are not expected to break it. Since a Kikko vault has no old-style
          key at all, there is nothing for an attacker to work out.
        </p>
        <div className="hiw-compare">
          <div className="hiw-compare-col hiw-compare-old">
            <span className="hiw-compare-tag">Normal Stellar account</span>
            <strong>Ed25519 key</strong>
            <span>Safe today, breakable by a big quantum computer.</span>
          </div>
          <div className="hiw-compare-col hiw-compare-new">
            <span className="hiw-compare-tag">Kikko vault</span>
            <strong>ML-DSA-65 key only</strong>
            <span>Built to stay safe even after quantum computers arrive.</span>
          </div>
        </div>
      </div>

      <div className="hiw-two">
        <div className="panel stack">
          <h3 className="hiw-h-icon">
            <Icon name="key" size={18} /> What stays with you
          </h3>
          <ul className="checks">
            <li>
              <Icon name="check" size={16} /> Your 24 words and your password
            </li>
            <li>
              <Icon name="check" size={16} /> Your secret key, which signs every action
            </li>
            <li>
              <Icon name="check" size={16} /> The final say on every payment
            </li>
          </ul>
        </div>
        <div className="panel stack">
          <h3 className="hiw-h-icon">
            <Icon name="spark" size={18} /> What the Kikko service does
          </h3>
          <ul className="checks">
            <li>
              <Icon name="check" size={16} /> Pays the network fees for you
            </li>
            <li>
              <Icon name="check" size={16} /> Sends your signed actions to Stellar
            </li>
            <li>
              <Icon name="x" size={16} /> It can never move your money by itself
            </li>
          </ul>
        </div>
      </div>

      <div className="panel stack">
        <h3>What else can a vault do?</h3>
        <div className="hiw-features">
          <Feature icon="move" title="Move an old account">
            Bring the funds of a normal Stellar wallet into a vault with one approval.
          </Feature>
          <Feature icon="spark" title="Use it from Claude">
            Paste one link into Claude and press Allow. Then ask it to pay, swap or set up a weekly payment. It
            uses an agent key with your limits, and the vault refuses anything past them.
          </Feature>
          <Feature icon="globe" title="Pay for a web page">
            Some pages ask for a few cents instead of a card or an account (x402). Your vault pays the exact price and the
            page opens.
          </Feature>
          <Feature icon="external" title="Use it in other apps">
            A Stellar app can ask your vault for something. Kikko shows what would leave the vault, and you approve it or
            refuse.
          </Feature>
          <Feature icon="key" title="Agent keys">
            Give a program or a helper a separate key with a spending limit, an end date and, if you want, a
            list of who it may pay.
          </Feature>
          <Feature icon="clock" title="Repeating payments">
            Rent or an allowance: approve once, and it pays the same amount every day, week or month.
          </Feature>
          <Feature icon="refresh" title="Price orders">
            Sell XLM for USDC, or the other way round, once the market reaches the price you chose.
          </Feature>
          <Feature icon="book" title="Address book">
            Save the people you pay by name. The list stays in this browser.
          </Feature>
          <Feature icon="users" title="Shared treasury">
            A team account where, for example, any 2 of 3 people must approve before money moves.
          </Feature>
          <Feature icon="doc" title="Signed records">
            Sign a file from your vault. Only its fingerprint goes on chain; the file stays with you.
          </Feature>
          <Feature icon="check" title="Verify a file">
            Anyone can check who signed a file and when. No wallet needed.
          </Feature>
          <Feature icon="refresh" title="Change your key">
            Replace your key with a new one and keep the same vault address.
          </Feature>
          <Feature icon="lock" title="Waiting period">
            Set how much can leave in a day. Larger sends wait, for example 24 hours, and you can cancel them.
          </Feature>
          <Feature icon="users" title="Trusted people">
            Lost your 24 words? People you chose can together hand your vault to a new key.
          </Feature>
          <Feature icon="key" title="Fingerprint or face">
            Start a vault with just a passkey, unlock with your device's own lock, and bring your vault to a new
            device with it.
          </Feature>
          <Feature icon="swap" title="Swap at the market price">
            Trade XLM, USDC and EURC inside your vault at Chainlink's market price, or add to a pool and earn its fees.
            Your balance is valued at the same prices.
          </Feature>
          <Feature icon="wallet" title="Withdraw without Kikko">
            If our service is ever down, pay the small network fee yourself from any Stellar account and take
            your money out.
          </Feature>
        </div>
      </div>

      <div className="panel stack">
        <h3>Common questions</h3>
        <div className="hiw-qas">
          <Qa q="What if I lose my phone or computer?">
            Open Kikko anywhere and choose <b>Restore your vault</b>. Your 24 words make the same key again, and
            Kikko finds your vault from it. If you backed up with a passkey, your passkey alone is enough.
          </Qa>
          <Qa q="What if I lose my 24 words?">
            If you named trusted people in <b>Security</b>, choose <b>Phrase lost or stolen?</b> on the first page. They
            approve a new key from their own vaults; after a waiting time you are back in, with the same address and
            funds.
          </Qa>
          <Qa q="What if someone steals my device or my key?">
            Prepare in <b>Security</b> while all is well: turn on the <b>waiting period</b> and name two or more{" "}
            <b>trusted people</b>. A thief can then take at most your daily limit each day, until your trusted people
            agree on a new key. From that moment the vault is locked and the old key can do nothing, not even stop them.
            Act quickly: a thief can also ask to remove your trusted people, which takes effect after the waiting time.
            Without trusted people nobody can shut the thief out, because the vault cannot tell two holders of the same
            key apart.
          </Qa>
          <Qa q="What if I forget my password?">
            The password only locks the copy of your key on this device. Use your 24 words to restore, then
            pick a new password.
          </Qa>
          <Qa q="What if someone gets my 24 words?">
            They could control your vault. Never type them into any website you do not trust and never share
            them. If you think they leaked, choose{" "}
            <b>Rotate key</b> in Settings right away. If the waiting period is on the key cannot be rotated at once:
            choose <b>Phrase lost or stolen?</b> on the first page and ask your trusted people instead.
          </Qa>
          <Qa q="Why don't I need XLM for fees?">
            The Kikko service pays them. It can do this safely because it only adds the fee; your signature
            covers what is being paid, to whom and how much.
          </Qa>
          <Qa q="What happens if the Kikko service stops?">
            Your vault is a program on Stellar, not a record in our database, so your funds stay where they
            are. The service is a helper that pays fees, not the owner of your vault. <b>Withdraw without Kikko</b>{" "}
            in Settings takes your money out with a fee you pay yourself.
          </Qa>
          <Qa q="Can Claude empty my vault?">
            No. Claude only gets an agent key, and the vault itself checks each request: allowed tokens, your limit
            per day or week, the people it may pay and an end date. It cannot touch your own key, your trusted people
            or plans you made. You can remove the key in one click, and Claude is disconnected at once.
          </Qa>
          <Qa q="Who pays my repeating payments when I'm offline?">
            Anyone may trigger a payment once it is due, but only to the person and amount you signed. The Kikko
            service does it for you; your daily limit still applies.
          </Qa>
          <Qa q="Can Kikko change my vault's rules?">
            Not without you. New code for vaults needs two of three post-quantum keys to agree, is announced on Stellar and
            waits a day. Your vault then changes only if you sign for that exact version. The service that pays your fees
            has no say in it.
          </Qa>
          <Qa q="Is this real money?">
            Not yet. Kikko runs on the Stellar test network, where coins have no value. Do not send real funds.
          </Qa>
        </div>
      </div>

      <div className="hiw-cta">
        <span className="muted">Want the full technical picture?</span>
        <Button variant="ghost" onClick={onDetailed}>
          Read the detailed version
        </Button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* The detailed version                                                */
/* ------------------------------------------------------------------ */

const TOC = [
  ["arch", "Architecture"],
  ["keys", "Keys"],
  ["vault", "The vault contract"],
  ["send", "Signing a transaction"],
  ["relayer", "The relayer and trust"],
  ["contexts", "Domain separation"],
  ["agents", "Agent keys"],
  ["claude", "Claude (MCP)"],
  ["x402", "x402 payments"],
  ["apps", "Other apps"],
  ["swap", "Prices and the swap pools"],
  ["plans", "Repeating payments and orders"],
  ["treasury", "N-of-M treasury"],
  ["records", "Signed records"],
  ["migrate", "Migration and rotation"],
  ["security", "Waiting period and recovery"],
  ["passkey", "Passkeys"],
  ["direct", "Without the Kikko service"],
  ["updates", "Who can change the code"],
  ["quantum", "What is post-quantum, and what is not"],
  ["sizes", "Sizes and costs"],
] as const;

function Detailed() {
  const { go } = useApp();
  const jump = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  return (
    <div className="stack hiw-body">
      <nav className="hiw-toc" aria-label="Sections">
        {TOC.map(([id, label], i) => (
          <button key={id} type="button" className="chip-btn" onClick={() => jump(id)}>
            {i + 1}. {label}
          </button>
        ))}
      </nav>

      <Section id="arch" n="01" title="Architecture">
        <p className="muted">
          Kikko has three parts. Keys and signing live only in the browser (or, for an agent key, in the program
          that holds it, such as the Kikko MCP server for Claude). A small relayer builds and pays for
          transactions. Five Soroban contracts on Stellar hold the rules and the money.
        </p>
        <div className="hiw-arch">
          <div className="hiw-node">
            <span className="hiw-node-icon">
              <Icon name="key" size={18} />
            </span>
            <strong>Browser app</strong>
            <ul>
              <li>Recovery phrase → ML-DSA-65 key</li>
              <li>Encrypted keystore</li>
              <li>Signs auth payloads</li>
              <li>Reads chain for verification</li>
            </ul>
          </div>
          <div className="hiw-link" aria-hidden="true">
            <span>action + ML-DSA signature</span>
            <Icon name="move" size={18} />
            <span>auth payload to sign</span>
          </div>
          <div className="hiw-node">
            <span className="hiw-node-icon">
              <Icon name="spark" size={18} />
            </span>
            <strong>Relayer</strong>
            <ul>
              <li>Allowlist of Kikko actions</li>
              <li>Simulates, sets resources</li>
              <li>Pool of fee-paying accounts</li>
              <li>Collects treasury approvals</li>
            </ul>
          </div>
          <div className="hiw-link" aria-hidden="true">
            <span>transaction, fee paid</span>
            <Icon name="move" size={18} />
            <span>result, events</span>
          </div>
          <div className="hiw-node hiw-node-chain">
            <span className="hiw-node-icon">
              <Icon name="shield" size={18} />
            </span>
            <strong>Stellar (Soroban)</strong>
            <ul>
              <li>
                <code>pq-factory</code> deploy, index, migrate
              </li>
              <li>
                <code>pq-account</code> vault, agents
              </li>
              <li>
                <code>pq-treasury</code> N-of-M
              </li>
              <li>
                <code>pq-records</code> document hashes
              </li>
              <li>
                <code>pq-swap</code> pool at Chainlink prices
              </li>
            </ul>
          </div>
        </div>
      </Section>

      <Section id="keys" n="02" title="Keys: from 24 words to ML-DSA-65">
        <Flow
          items={[
            { label: "24-word phrase", sub: "BIP-39, 256-bit entropy" },
            { label: "BIP-39 seed", sub: "64 bytes" },
            { label: "HKDF-SHA256", sub: 'info "kikko:ml-dsa-65:v1"' },
            { label: "32-byte seed", sub: "deterministic" },
            { label: "ML-DSA-65 keypair", sub: "FIPS 204" },
          ]}
        />
        <ul className="hiw-list">
          <li>
            The same phrase always gives the same key. That is what makes restore work: the app derives the
            key, hashes the public key and asks the factory which vault it owns.
          </li>
          <li>
            On this device the phrase is stored encrypted: <b>PBKDF2-SHA256 with 600,000 iterations</b> turns
            your password into an <b>AES-256-GCM</b> key, all with the browser's WebCrypto.
          </li>
          <li>
            The secret key exists only in memory while the vault is unlocked. Locking the vault, closing the tab,
            or leaving it alone for 15 minutes drops it.
          </li>
          <li>
            Signing runs in the browser with an open-source JavaScript ML-DSA library. No server ever sees the
            phrase or the secret key.
          </li>
        </ul>
      </Section>

      <Section id="vault" n="03" title="The vault contract">
        <p className="muted">
          A vault is a Soroban <b>custom account contract</b>. Stellar calls its <code>__check_auth</code>{" "}
          whenever someone needs the vault's permission, for example to move tokens out of it.
        </p>
        <pre className="tech hiw-code">{`fn __check_auth(env, payload: Hash<32>, signature, contexts) {
    // owner: raw ML-DSA-65 signature (3309 bytes)
    env.crypto().ml_dsa_65_verify(&owner_key, &payload, &sig, "kikko:auth:v1");
    // agent: signature + policy checks for every context (see 07)
}`}</pre>
        <ul className="hiw-list">
          <li>
            Verification runs on chain through the ML-DSA host function added in protocol 30 (CAP-0087). There
            is <b>no Ed25519 key</b> anywhere behind the account, so there is nothing classical to attack.
          </li>
          <li>
            The factory deploys vaults at a <b>deterministic address</b> derived from the public key. Anyone
            may call <code>deploy</code>; the address depends only on the key, and only the key holder can
            ever move funds out.
          </li>
          <li>
            The factory keeps an index <code>sha256(public key) → vault</code>, which is how a recovery phrase
            finds its vault again.
          </li>
          <li>Vaults hold any Stellar asset contract; the app shows XLM, USDC and EURC.</li>
        </ul>
      </Section>

      <Section id="send" n="04" title="Signing a transaction, step by step">
        <ol className="steps-list hiw-numbered">
          <li>
            <span>1</span>The app sends the action (for example "transfer 10 USDC to G…") to the relayer.
          </li>
          <li>
            <span>2</span>The relayer checks it against its allowlist, simulates it and returns the Soroban
            authorization entry the vault must approve.
          </li>
          <li>
            <span>3</span>The browser checks that the entry is exactly the call you asked for, sets a short expiry (about 60
            ledgers, roughly 5 minutes) and builds the authorization preimage: network id, nonce, expiry and
            the exact contract call.
          </li>
          <li>
            <span>4</span>The SHA-256 of that preimage, a 32-byte payload, is signed with ML-DSA-65 under the
            context <code>kikko:auth:v1</code>.
          </li>
          <li>
            <span>5</span>The relayer places the signature in the transaction, uses one of its own accounts as
            the source and pays the fee.
          </li>
          <li>
            <span>6</span>Stellar calls the vault's <code>__check_auth</code>, which verifies the signature
            on chain. Only then does the token transfer happen.
          </li>
        </ol>
      </Section>

      <Section id="relayer" n="05" title="The relayer and what you have to trust">
        <div className="hiw-two">
          <div className="hiw-trust hiw-trust-can">
            <strong>
              <Icon name="check" size={16} /> The relayer can
            </strong>
            <ul>
              <li>Pay fees and submit your signed actions</li>
              <li>Refuse or delay a request</li>
              <li>See your public actions (as anyone can on chain)</li>
            </ul>
          </div>
          <div className="hiw-trust hiw-trust-cannot">
            <strong>
              <Icon name="x" size={16} /> The relayer cannot
            </strong>
            <ul>
              <li>Sign anything for your vault</li>
              <li>Change the amount, the token or the recipient</li>
              <li>Replay an old approval: nonce and expiry stop it</li>
              <li>Change the vault code: it is not one of the keys that can</li>
            </ul>
          </div>
        </div>
        <p className="muted">
          Your signature covers the whole contract call, so the relayer is a fee payer and a courier, not a
          custodian. Its keys only pay for Kikko&apos;s own actions and for calls a Kikko vault has approved, and it spreads load over
          several funded payer accounts. Whoever stole those keys would get the XLM set aside for fees, and nothing else:
          no contract gives them a right. It also keeps the shared contracts alive on chain and reads the factory&apos;s
          and the vault&apos;s events to show activity.
        </p>
      </Section>

      <Section id="contexts" n="06" title="Domain separation">
        <p className="muted">
          ML-DSA (FIPS 204) lets a signature carry a context string. Kikko gives every role its own, so a
          signature made for one purpose can never be reused for another.
        </p>
        <div className="hiw-table" role="table">
          {[
            ["kikko:auth:v1", "Vault owner approves a contract call"],
            ["kikko:agent:v1", "Agent key approves a payment within its policy"],
            ["kikko:treasury:v1", "One signer's approval of a treasury action"],
            ["kikko:document:v1", "Detached signature for an offline document proof"],
          ].map(([ctx, use]) => (
            <div className="hiw-tr" role="row" key={ctx}>
              <code role="cell">{ctx}</code>
              <span role="cell">{use}</span>
            </div>
          ))}
        </div>
        <p className="muted small">
          Example: the same person may be a vault owner and a treasury signer with one key. A vault signature
          never counts as a treasury approval, and the other way around.
        </p>
      </Section>

      <Section id="agents" n="07" title="Agent keys: limited spending on chain">
        <p className="muted">
          The owner can give a separate ML-DSA key limited rights. The rules live in the vault contract, so a
          stolen or misbehaving agent key can never go past them.
        </p>
        <ul className="hiw-list">
          <li>Allowed tokens (up to 4), each with a spending limit per period; the period resets on its own.</li>
          <li>An optional list of allowed recipients (up to 10). Adding the swap pools lets it swap and add or remove liquidity.</li>
          <li>
            It may call <code>transfer</code>, a pool's <code>swap</code>, <code>deposit</code> and{" "}
            <code>withdraw</code>, and set up its own repeating payments and price orders. Every token that leaves is
            charged to its limit, also each time one of its plans pays out.
          </li>
          <li>An expiry ledger; at most about 6 months. Up to 10 agents per vault.</li>
          <li>
            The owner can revoke an agent at any time, which also ends its plans. An agent cannot add agents, rotate
            keys, touch the owner's plans or sign anything else.
          </li>
        </ul>
        <p className="muted small">
          An agent holds no XLM and has no Stellar account: it only signs, and the relayer pays. The repository
          includes an example program that pays for tasks on its own this way.
        </p>
      </Section>

      <Section id="claude" n="08" title="Claude, through the Model Context Protocol">
        <Flow
          items={[
            { label: "You ask Claude", sub: '"pay Mom 20 USDC"' },
            { label: "Kikko MCP", sub: "/mcp or on your computer" },
            { label: "Agent key signs", sub: 'ML-DSA-65, "kikko:agent:v1"' },
            { label: "Relayer pays the fee", sub: "same allowlist" },
            { label: "Vault checks policy", sub: "on chain" },
          ]}
        />
        <ul className="hiw-list">
          <li>
            <b>One link.</b> The relayer serves MCP over HTTP at <code>/mcp</code> and is an OAuth 2.1 server with
            dynamic client registration and PKCE. Claude finds it from the link alone, then sends you to Kikko's{" "}
            <b>Allow</b> screen.
          </li>
          <li>
            Allow adds a fresh agent key to your vault on chain with the limits, period and end date you picked. The
            key is sealed with AES-256-GCM inside the token Claude keeps, so the server stores nothing; it opens the
            token for each request and signs with that key. Tokens end when the key does. The sealing secret is random and
            separate from the key that pays fees.
          </li>
          <li>
            18 tools: balances, prices, history, send, payment links, swap, pool, repeating payments, price orders and
            x402 payments.
            Before signing, the server checks the request against the key's policy and explains a refusal in plain
            words. That is a courtesy: the vault contract runs the same checks and is what actually enforces them.
          </li>
          <li>
            To disconnect, remove the key in <b>Settings → Agent keys</b>. If you would rather keep the key on your
            own computer, <code>mcp/</code> also runs locally over stdio; the <b>Use with Claude</b> page writes the
            setup for you.
          </li>
        </ul>
      </Section>

      <Section id="x402" n="09" title="Paying for web pages with x402">
        <Flow
          items={[
            { label: "GET the page", sub: "402 + price" },
            { label: "Vault signs", sub: "transfer(vault, page, price)" },
            { label: "GET again", sub: "with the signed payment" },
            { label: "Facilitator settles", sub: "vault checks ML-DSA-65" },
            { label: "Page opens", sub: "200 + transaction" },
          ]}
        />
        <ul className="hiw-list">
          <li>
            <b>x402 version 2</b>, scheme <code>exact</code> on Stellar. The signature covers one transfer to one address
            for one amount and lapses after about a minute, so neither the page nor the facilitator can take more.
          </li>
          <li>
            The relayer runs a facilitator at <code>/x402</code> (<code>verify</code>, <code>settle</code>,{" "}
            <code>supported</code>) that takes payments from Kikko vaults only, so every payment it settles was approved
            with a post-quantum signature. One signed payment opens a page once.
          </li>
          <li>
            Any server can charge with it: answer 402 with a price and hand the payment to the facilitator. Claude pays
            the same way with its agent key, inside its limits.
          </li>
        </ul>
        <div className="row">
          <Button variant="ghost" onClick={() => go("x402")}>
            <Icon name="globe" size={16} /> Try it
          </Button>
        </div>
      </Section>

      <Section id="apps" n="10" title="Using a vault in other apps">
        <Flow
          items={[
            { label: "App opens Kikko", sub: "a window of its own" },
            { label: "Request", sub: "postMessage, checked origin" },
            { label: "Wallet reads it", sub: "simulated on Stellar" },
            { label: "You approve", sub: "ML-DSA-65 on that call" },
            { label: "Relayer sends", sub: "vault checks, hash goes back" },
          ]}
        />
        <ul className="hiw-list">
          <li>
            An app loads one file, <code>connect.js</code>, with the methods of <b>SEP-43</b>. It gets your vault&apos;s
            address and answers to its requests, never a key.
          </li>
          <li>
            <b>What you see is what you sign.</b> The wallet lists every transfer, allowance and nested call from the
            authorization itself, not from what the app says about it. What you should get back comes from a simulation.
          </li>
          <li>
            Calls on the vault itself, on the factory or in someone else&apos;s recovery are <b>never signed for an app</b>.
            The daily limit holds here too: for the coins you set it on, it counts transfers and allowances, nested ones
            as well.
          </li>
          <li>
            The relayer pays the fee, up to 1 XLM a call, for calls approved by a Kikko vault that succeed in a
            simulation. An app can also ask for the signed transaction and send it itself.
          </li>
          <li>
            It is not tied to Kikko&apos;s own contracts: a vault has bought EURC on a public testnet exchange that we did not
            write. <ExplorerLink href="https://stellar.expert/explorer/testnet/tx/1b840da6e52aa0c71ac8f58b4fd2547af19a83058022113ade75000ad86c79ec">See it on Stellar</ExplorerLink>
          </li>
        </ul>
        <div className="row">
          <Button variant="ghost" onClick={() => go("apps")}>
            <Icon name="link" size={16} /> Connect apps
          </Button>
        </div>
      </Section>

      <Section id="swap" n="11" title="Prices and the swap pools">
        <ul className="hiw-list">
          <li>
            <code>pq-swap</code> is a pool for one pair of tokens; Kikko runs three: XLM/USDC, EURC/USDC and EURC/XLM. It
            trades at the <b>Chainlink</b> price on Stellar, not at the ratio of its reserves, with a 0.3% fee that goes to
            liquidity providers. A stale or missing price stops trading instead of guessing.
          </li>
          <li>
            Anyone can add one or both of a pair's tokens and receive pool shares; withdrawing returns their part of the reserves,
            fees included.
          </li>
          <li>
            A pool pays out only what it holds. Test EURC is scarce, so the two EURC pools are small: the wallet marks
            them <b>Low liquidity</b> and says how much you can swap at once.
          </li>
          <li>
            The wallet values balances at the same feed (XLM, USDC and EURC), so a swap never makes your total look
            larger than it is.
          </li>
        </ul>
      </Section>

      <Section id="plans" n="12" title="Repeating payments and price orders">
        <ul className="hiw-list">
          <li>
            <b>Repeating payments</b> live in the vault: token, recipient, amount, interval and how many times. The
            owner signs once. After that anyone may call <code>pay_recurring</code> when one is due; the vault pays only
            what was signed, and the daily limit still applies.
          </li>
          <li>
            <b>Price orders</b> sell a fixed amount at one of the pools once it returns at least the minimum you set.{" "}
            <code>fill_order</code> is also open to anyone, and the vault checks the swap's result itself.
          </li>
          <li>
            Every minute the relayer's keeper triggers due payments and fillable orders. Plans can be cancelled at any
            time, and plans made by an agent end when the agent expires or is revoked.
          </li>
        </ul>
      </Section>

      <Section id="treasury" n="13" title="N-of-M treasury">
        <ul className="hiw-list">
          <li>A separate account contract controlled by M ML-DSA-65 keys (up to 10), of which any N must approve.</li>
          <li>
            Every approval is its own post-quantum signature over the same authorization payload, made with the
            treasury context.
          </li>
          <li>
            One signer proposes, the relayer collects the approvals, and once N are in, the action runs in a
            single transaction.
          </li>
          <li>Changing signers or the threshold also needs N approvals.</li>
          <li>The factory publishes signer changes, so each wallet can find the treasuries its key belongs to.</li>
        </ul>
      </Section>

      <Section id="records" n="14" title="Signed records and public verification">
        <Flow
          items={[
            { label: "Your file", sub: "stays on your device" },
            { label: "SHA-256", sub: "computed in the browser" },
            { label: "pq-records.sign", sub: "vault or treasury approves" },
            { label: "On-chain record", sub: "signer, time, key hash" },
          ]}
        />
        <ul className="hiw-list">
          <li>Only the 32-byte hash is stored. The file itself is never uploaded.</li>
          <li>
            The record keeps who signed, the ledger time and, for a vault, the hash of the key used at that
            moment. Up to 20 accounts can sign the same file; a signer can later withdraw, and the record shows
            when.
          </li>
          <li>
            The verify page reads Stellar directly. It needs no wallet and keeps working even if the Kikko
            service is down.
          </li>
        </ul>
      </Section>

      <Section id="migrate" n="15" title="Migration and key rotation">
        <ul className="hiw-list">
          <li>
            <b>Migration:</b> the factory's <code>migrate</code> moves several token balances from a classic{" "}
            <code>G…</code> account into a Kikko vault or treasury under one authorization. That is the last
            time the old Ed25519 key needs to sign anything.
          </li>
          <li>
            <b>Rotation:</b> the owner can replace the vault key. The current key must approve, the vault address
            stays the same, and the factory index moves to the new key, so the old phrase no longer finds or
            controls the vault.
          </li>
        </ul>
      </Section>

      <Section id="security" n="16" title="Waiting period and recovery">
        <ul className="hiw-list">
          <li>
            <b>Daily limit:</b> the vault checks every signature it accepts, the owner's and its agents', against a
            per-token allowance for 24 hours. Transfers, approvals and burns out of the vault count. Going over
            refuses the whole authorization.
          </li>
          <li>
            <b>Scheduled sends:</b> larger amounts go through <code>schedule_transfer</code> and pay out after the
            delay; anyone may trigger the payout then, and the owner can cancel until then.
          </li>
          <li>
            <b>No quick way around it:</b> loosening the limit, shortening the delay or turning it off waits the
            current delay, and the owner key cannot be replaced while it is on.
          </li>
          <li>
            <b>Recovery:</b> up to 5 guardians, which are other Kikko vaults, approve the hash of a new key with their
            own ML-DSA signatures. Once enough agree, it waits the recovery delay. Finishing replaces the key, cancels
            everything waiting and removes all
            agents.
          </li>
          <li>
            <b>Against a stolen key:</b> where two or more guardians must agree, their agreement outranks the owner key.
            Until the recovery ends, the vault refuses every owner and agent signature, and scheduled sends and plans do
            not pay out; only the guardians can call it off with <code>withdraw_approval</code>. Changing guardians
            waits the longer of the recovery delay and the waiting period. With a single guardian the vault stays
            usable, the owner can cancel, and the wait is never less than the waiting period.
          </li>
          <li>
            <b>What that trusts:</b> enough guardians acting together can take the vault. Name people who would not do
            that.
          </li>
          <li>
            <b>Updates:</b> <code>upgrade(wasm_hash)</code> needs the owner's signature over the hash of the exact code,
            and that must be the code the factory offers. See section 18 for who decides what it offers.
          </li>
        </ul>
      </Section>

      <Section id="passkey" n="17" title="Passkeys">
        <ul className="hiw-list">
          <li>
            A passkey never signs for the vault: the vault only accepts ML-DSA. Kikko uses the passkey's PRF
            extension to get a 32-byte secret that only the passkey can produce, after your fingerprint, face or PIN.
          </li>
          <li>
            HKDF-SHA-256 turns it into an AES-256-GCM key that seals the phrase's 32 bytes of entropy (61 bytes in
            all). Both resist quantum computers.
          </li>
          <li>
            The sealed phrase unlocks the vault on this device, and can be stored on the vault itself. The passkey's
            user handle is the vault address, so on a new device the passkey alone finds and opens it.
          </li>
        </ul>
      </Section>

      <Section id="direct" n="18" title="Without the Kikko service">
        <ul className="hiw-list">
          <li>
            Any Stellar account can submit a vault transaction; the relayer is just a convenient one. The{" "}
            <b>Withdraw without Kikko</b> page builds the transfer in the browser, simulates it against public Stellar
            RPC, has your vault key sign it, and lets an account you choose pay the fee.
          </li>
          <li>
            A passkey quick-start vault keeps its sealed phrase on the vault itself, so even that needs nothing from
            Kikko to open.
          </li>
        </ul>
      </Section>

      <Section id="updates" n="19" title="Who can change the code">
        <ul className="hiw-list">
          <li>
            The factory's admin is a <code>pq-treasury</code> multisig that the factory created itself: 2 of 3 ML-DSA-65
            keys, none of them on a server. The factory refuses any other kind of admin, including one whose threshold
            drops below two.
          </li>
          <li>
            <code>propose_change</code> announces new vault code, or a new admin, on chain. It takes effect with{" "}
            <code>finish_change</code> after a fixed 24 hours; until then the admin can cancel it. Nobody can shorten the
            wait.
          </li>
          <li>
            New vaults get the new code from then on. A vault that exists changes only when its owner signs{" "}
            <code>upgrade</code> with that code's hash. The wallet carries the hashes it was built with and refuses to make
            a vault or sign an update for anything else.
          </li>
          <li>The treasury, records and swap contracts have no update function at all.</li>
        </ul>
      </Section>

      <Section id="quantum" n="20" title="What is post-quantum, and what is not">
        <div className="hiw-two">
          <div className="hiw-trust hiw-trust-can">
            <strong>
              <Icon name="check" size={16} /> Post-quantum in Kikko
            </strong>
            <ul>
              <li>Vaults, agent keys and treasuries: ML-DSA-65 only</li>
              <li>Recovery approvals and signed records</li>
              <li>x402 payments, and the vault the example page is paid to</li>
              <li>The admin of the vault code</li>
              <li>Everything Kikko encrypts: AES-256-GCM</li>
            </ul>
          </div>
          <div className="hiw-trust hiw-trust-cannot">
            <strong>
              <Icon name="x" size={16} /> Not post-quantum yet
            </strong>
            <ul>
              <li>Stellar itself: a transaction's fee is paid by an Ed25519 account. Ours hold only fee money and have no rights.</li>
              <li>Stellar's validators, the coins' issuers and the Chainlink feed, which Kikko relies on</li>
              <li>A normal Stellar wallet you deposit from</li>
            </ul>
          </div>
        </div>
      </Section>

      <Section id="sizes" n="21" title="Sizes and costs">
        <div className="hiw-table" role="table">
          <div className="hiw-tr hiw-th" role="row">
            <span role="columnheader" />
            <span role="columnheader">Ed25519</span>
            <span role="columnheader">ML-DSA-65</span>
          </div>
          {[
            ["Public key", "32 bytes", "1,952 bytes"],
            ["Signature", "64 bytes", "3,309 bytes"],
            ["Security level", "classical only", "NIST level 3, post-quantum"],
          ].map(([k, a, b]) => (
            <div className="hiw-tr hiw-tr-3" role="row" key={k}>
              <span role="cell">{k}</span>
              <span role="cell">{a}</span>
              <span role="cell">{b}</span>
            </div>
          ))}
        </div>
        <p className="muted small">
          Post-quantum signatures are bigger, so transactions cost a bit more. Because the relayer pays, users
          do not feel it. Ten treasury approvals use roughly 25M of the 400M instructions and 33 KB of the
          132 KB a transaction may use.
        </p>
      </Section>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Page                                                                */
/* ------------------------------------------------------------------ */

export function HowItWorks() {
  const { go } = useApp();
  const [mode, setMode] = useState<Mode>("simple");
  const pick = (m: Mode) => {
    setMode(m);
    window.scrollTo({ top: 0 });
  };
  return (
    <Page wide>
      <div className="hiw">
        <BackLink onClick={() => go("home")} />
        <div className="hero hiw-hero">
          <span className="eyebrow">
            <Icon name="spark" size={14} /> How it works
          </span>
          <h1>
            Post-quantum money, explained.
          </h1>
          <p className="lead">
            {mode === "simple"
              ? "The short version, in plain words. No crypto background needed."
              : "Keys, contracts, signatures and the trust model, for developers and reviewers."}
          </p>
          <div className="segmented hiw-mode" role="radiogroup" aria-label="Level of detail">
            <button
              type="button"
              role="radio"
              aria-checked={mode === "simple"}
              className={mode === "simple" ? "on" : ""}
              onClick={() => pick("simple")}
            >
              Simple
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={mode === "detailed"}
              className={mode === "detailed" ? "on" : ""}
              onClick={() => pick("detailed")}
            >
              Detailed
            </button>
          </div>
        </div>
        {mode === "simple" ? <Simple onDetailed={() => pick("detailed")} /> : <Detailed />}
      </div>
    </Page>
  );
}
