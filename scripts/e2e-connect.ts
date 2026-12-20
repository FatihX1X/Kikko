// End-to-end check of connecting Claude with one link, against testnet and a
// running relayer. It plays both sides: Claude (discovery, registration,
// sign-in with PKCE, tokens, MCP over HTTP) and the wallet's Allow screen (an
// agent key with limits, handed to the sign-in). Then it pays within the
// limit, is refused over it, and is cut off when the owner removes the key.
// Usage: npm run relayer   (in another terminal)
//        npm run e2e:connect
import { createHash, randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Contract, Keypair, nativeToScVal, rpc, TransactionBuilder } from "@stellar/stellar-sdk";
import {
  decodeAgentKey,
  encodeAgentKey,
  generateAgentSeed,
  generateMnemonic,
  keypairFromMnemonic,
  keypairFromSeed,
  RelayerClient,
  toBase64,
  toStroops,
  type Action,
} from "@kikko/sdk";

const RELAYER = (process.env.RELAYER_URL ?? "http://localhost:8787").replace(/\/+$/, "");
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const client = new RelayerClient(RELAYER);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function step(msg: string) {
  console.log(`\n▶ ${msg}`);
}
function check(ok: boolean, msg: string) {
  if (!ok) throw new Error(`FAILED: ${msg}`);
  console.log(`  ✓ ${msg}`);
}
async function json<T>(res: Response): Promise<T> {
  const body = (await res.json()) as T;
  if (!res.ok) throw new Error(`${res.status}: ${JSON.stringify(body)}`);
  return body;
}

async function main() {
  const info = await client.info();
  const server = new rpc.Server(info.rpcUrl);

  step("a new vault with 50 XLM, and a payee");
  const owner = keypairFromMnemonic(generateMnemonic());
  const { address: vault } = await client.deploy(owner.publicKey);
  const { address: payee } = await client.deploy(keypairFromMnemonic(generateMnemonic()).publicKey);
  const classic = Keypair.random();
  check((await fetch(`https://friendbot.stellar.org/?addr=${classic.publicKey()}`)).ok, "friendbot funded a classic account");
  let tx = new TransactionBuilder(await server.getAccount(classic.publicKey()), { fee: "10000", networkPassphrase: info.networkPassphrase })
    .addOperation(
      new Contract(info.tokens.XLM).call(
        "transfer",
        nativeToScVal(classic.publicKey(), { type: "address" }),
        nativeToScVal(vault, { type: "address" }),
        nativeToScVal(BigInt(toStroops("50")), { type: "i128" }),
      ),
    )
    .setTimeout(120)
    .build();
  tx = await server.prepareTransaction(tx);
  tx.sign(classic);
  const sent = await server.sendTransaction(tx);
  for (let i = 0; i < 60 && (await server.getTransaction(sent.hash)).status !== "SUCCESS"; i++) await sleep(1000);
  check((await client.account(vault)).balances.XLM === toStroops("50"), `vault ${vault} holds 50 XLM`);
  const asOwner = (action: Action) => client.execute(action, vault, owner, info.networkPassphrase);

  step("Claude finds how to sign in");
  const first = await fetch(`${RELAYER}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  const challenge = first.headers.get("www-authenticate") ?? "";
  check(first.status === 401 && challenge.includes("resource_metadata="), "/mcp asks for sign-in and says where to look");
  const prm = await json<{ authorization_servers: string[] }>(await fetch(challenge.match(/resource_metadata="([^"]+)"/)![1]));
  const asm = await json<{ registration_endpoint: string; authorization_endpoint: string; token_endpoint: string }>(
    await fetch(`${prm.authorization_servers[0]}/.well-known/oauth-authorization-server`),
  );
  check(!!asm.registration_endpoint && !!asm.token_endpoint, "it found the sign-in server");
  const reg = await json<{ client_id: string }>(
    await fetch(asm.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Claude", redirect_uris: [CALLBACK] }),
    }),
  );
  check(!!reg.client_id, "Claude registered itself");

  const verifier = randomBytes(32).toString("base64url");
  const pkce = createHash("sha256").update(verifier).digest("base64url");
  const authorize = new URL(asm.authorization_endpoint);
  for (const [k, v] of Object.entries({
    response_type: "code",
    client_id: reg.client_id,
    redirect_uri: CALLBACK,
    state: "s123",
    code_challenge: pkce,
    code_challenge_method: "S256",
    scope: "vault",
  })) {
    authorize.searchParams.set(k, v);
  }
  const toWallet = await fetch(authorize, { redirect: "manual" });
  const walletLink = toWallet.headers.get("location") ?? "";
  check(toWallet.status === 302 && walletLink.includes("#/connect?req="), `the person is sent to the wallet: ${walletLink.slice(0, 48)}…`);
  const req = new URLSearchParams(walletLink.split("#/connect?")[1]).get("req")!;

  step("the wallet's Allow screen: 20 XLM a day for 7 days");
  const shown = await json<{ clientName: string; redirectHost: string; trusted: boolean }>(
    await fetch(`${RELAYER}/oauth/request?req=${encodeURIComponent(req)}`),
  );
  check(shown.clientName === "Claude" && shown.redirectHost === "claude.ai" && shown.trusted, "it shows Claude, returning to claude.ai");
  const seed = generateAgentSeed();
  const { latestLedger } = await client.agents(vault);
  await asOwner({
    type: "addAgent",
    account: vault,
    publicKey: toBase64(keypairFromSeed(seed).publicKey),
    limits: [{ token: "XLM", amount: toStroops("20") }],
    recipients: [],
    periodLedgers: 17_280,
    expiresLedger: latestLedger + 7 * 17_280,
  });
  const keyText = encodeAgentKey(vault, seed);
  let redirect = "";
  for (let i = 0; i < 8 && !redirect; i++) {
    const r = await fetch(`${RELAYER}/oauth/approve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ req, agentKey: keyText, contacts: { Payee: payee } }),
    });
    if (r.status === 409) await sleep(2500);
    else redirect = (await json<{ redirect: string }>(r)).redirect;
  }
  const back = new URL(redirect);
  check(back.origin + back.pathname === CALLBACK && back.searchParams.get("state") === "s123", "Allow sends the person back to Claude with a code");

  step("Claude swaps the code for tokens");
  const tokens = await json<{ access_token: string; refresh_token: string; expires_in: number }>(
    await fetch(asm.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: back.searchParams.get("code")!,
        code_verifier: verifier,
        client_id: reg.client_id,
        redirect_uri: CALLBACK,
      }),
    }),
  );
  check(!!tokens.access_token && !!tokens.refresh_token, `tokens issued, valid ${Math.round(tokens.expires_in / 86400)} days`);
  check(!tokens.access_token.includes(keyText.split(":")[2]), "the token does not show the agent key");

  const claude = new Client({ name: "Claude", version: "1" });
  await claude.connect(
    new StreamableHTTPClientTransport(new URL(`${RELAYER}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${tokens.access_token}` } },
    }),
  );
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await claude.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    const text = r.content.map((c) => c.text).join("\n");
    console.log(`  [${name}${r.isError ? " ✗" : ""}] ${text.split("\n").join("\n      ")}`);
    return { text, ok: !r.isError };
  };

  step("Claude uses the vault over the link");
  check((await claude.listTools()).tools.length === 16, "16 tools");
  check((await call("kikko_balances")).text.includes("50 XLM"), "it sees 50 XLM");
  check((await call("kikko_send", { to: "Payee", token: "XLM", amount: "3" })).ok, "it paid the contact 3 XLM by name");
  check(BigInt((await client.account(payee)).balances.XLM) === BigInt(toStroops("3")), "the payee got 3 XLM");
  check(!(await call("kikko_send", { to: "Payee", token: "XLM", amount: "25" })).ok, "25 XLM is over the 20 a day: refused");

  step("the owner disconnects Claude by removing the key");
  await asOwner({ type: "revokeAgent", account: vault, agent: decodeAgentKey(keyText).id });
  check(!(await call("kikko_send", { to: "Payee", token: "XLM", amount: "1" })).ok, "after that nothing goes out");
  await claude.close();

  console.log("\nAll connect checks passed.");
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
