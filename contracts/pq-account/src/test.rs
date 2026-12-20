extern crate std;

use ml_dsa::{ExpandedSigningKey, MlDsa65};
use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contractimpl,
    testutils::{Address as _, BytesN as _, Events as _, Ledger as _},
    vec, Address, BytesN, Env, Error, IntoVal, Symbol, Val, Vec,
};

use crate::{
    key_hash, AccountError, AgentLimit, AgentSignature, PqAccount, PqAccountArgs,
    PqAccountClient, AGENT_CONTEXT, CONTEXT, MAX_AGENTS, PUBLIC_KEY_LEN, SIGNATURE_LEN,
};

// Stands in for the factory: records the last reindex call.
#[contract]
struct MockFactory;

#[contractimpl]
impl MockFactory {
    pub fn reindex(env: Env, account: Address, old_key_hash: BytesN<32>, new_key_hash: BytesN<32>) {
        account.require_auth();
        env.storage()
            .instance()
            .set(&0u32, &(account, old_key_hash, new_key_hash));
    }
}

fn keypair(seed: u8) -> ExpandedSigningKey<MlDsa65> {
    ExpandedSigningKey::from_seed(&[seed; 32].into())
}

fn public_key(env: &Env, signer: &ExpandedSigningKey<MlDsa65>) -> BytesN<PUBLIC_KEY_LEN> {
    BytesN::from_array(env, &signer.verifying_key().encode().into())
}

fn sign(
    env: &Env,
    signer: &ExpandedSigningKey<MlDsa65>,
    payload: &BytesN<32>,
    context: &[u8],
) -> Val {
    let signature = signer
        .sign_deterministic(payload.to_array().as_slice(), context)
        .unwrap();
    BytesN::<SIGNATURE_LEN>::from_array(env, &signature.encode().into()).into_val(env)
}

fn setup(env: &Env, signer: &ExpandedSigningKey<MlDsa65>) -> (Address, Address) {
    let factory = env.register(MockFactory, ());
    let account = env.register(
        PqAccount,
        PqAccountArgs::__constructor(&factory, &public_key(env, signer)),
    );
    (factory, account)
}

fn invalid_signature() -> Error {
    Error::from_type_and_code(
        soroban_sdk::xdr::ScErrorType::Crypto,
        soroban_sdk::xdr::ScErrorCode::InvalidInput,
    )
}

#[test]
fn valid_signature_passes() {
    let env = Env::default();
    let signer = keypair(0);
    let (_, account) = setup(&env, &signer);
    let payload = BytesN::random(&env);
    assert_eq!(
        env.try_invoke_contract_check_auth::<Error>(
            &account,
            &payload,
            sign(&env, &signer, &payload, CONTEXT),
            &vec![&env],
        ),
        Ok(())
    );
}

#[test]
fn other_key_fails() {
    let env = Env::default();
    let (_, account) = setup(&env, &keypair(0));
    let payload = BytesN::random(&env);
    assert_eq!(
        env.try_invoke_contract_check_auth::<Error>(
            &account,
            &payload,
            sign(&env, &keypair(1), &payload, CONTEXT),
            &vec![&env],
        ),
        Err(Ok(invalid_signature()))
    );
}

#[test]
fn other_payload_fails() {
    let env = Env::default();
    let signer = keypair(0);
    let (_, account) = setup(&env, &signer);
    let payload = BytesN::random(&env);
    let other = BytesN::random(&env);
    assert_eq!(
        env.try_invoke_contract_check_auth::<Error>(
            &account,
            &payload,
            sign(&env, &signer, &other, CONTEXT),
            &vec![&env],
        ),
        Err(Ok(invalid_signature()))
    );
}

#[test]
fn empty_context_fails() {
    let env = Env::default();
    let signer = keypair(0);
    let (_, account) = setup(&env, &signer);
    let payload = BytesN::random(&env);
    assert_eq!(
        env.try_invoke_contract_check_auth::<Error>(
            &account,
            &payload,
            sign(&env, &signer, &payload, b""),
            &vec![&env],
        ),
        Err(Ok(invalid_signature()))
    );
}

#[test]
fn rotate_key_switches_owner_and_reindexes() {
    let env = Env::default();
    env.mock_all_auths();
    let old = keypair(0);
    let new = keypair(1);
    let (factory, account) = setup(&env, &old);
    let client = PqAccountClient::new(&env, &account);

    client.rotate_key(&public_key(&env, &new));
    // Events are reported for the last invocation only.
    assert!(!env.events().all().events().is_empty());

    assert_eq!(client.public_key(), public_key(&env, &new));
    assert_eq!(client.factory(), factory);
    let recorded: (Address, BytesN<32>, BytesN<32>) = env.as_contract(&factory, || {
        env.storage().instance().get(&0u32).unwrap()
    });
    assert_eq!(
        recorded,
        (
            account.clone(),
            key_hash(&env, &public_key(&env, &old)),
            key_hash(&env, &public_key(&env, &new)),
        )
    );

    // The old key no longer authorizes the account; the new one does.
    let payload = BytesN::random(&env);
    assert_eq!(
        env.try_invoke_contract_check_auth::<Error>(
            &account,
            &payload,
            sign(&env, &old, &payload, CONTEXT),
            &vec![&env],
        ),
        Err(Ok(invalid_signature()))
    );
    assert_eq!(
        env.try_invoke_contract_check_auth::<Error>(
            &account,
            &payload,
            sign(&env, &new, &payload, CONTEXT),
            &vec![&env],
        ),
        Ok(())
    );
}

#[test]
fn rotate_to_same_key_fails() {
    let env = Env::default();
    env.mock_all_auths();
    let signer = keypair(0);
    let (_, account) = setup(&env, &signer);
    let client = PqAccountClient::new(&env, &account);
    assert_eq!(
        client.try_rotate_key(&public_key(&env, &signer)),
        Err(Ok(AccountError::SameKey))
    );
}

fn from_hex(s: &str) -> std::vec::Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

// The wallet signs in the browser with a different ML-DSA implementation
// than the host uses. `wallet_signature.txt` is produced by the wallet code
// (`npm run fixture -w @kikko/sdk`) and must verify here unchanged.
#[test]
fn wallet_signature_verifies() {
    let env = Env::default();
    let mut lines = include_str!("fixtures/wallet_signature.txt").lines();
    let pk = from_hex(lines.next().unwrap());
    let payload = from_hex(lines.next().unwrap());
    let sig = from_hex(lines.next().unwrap());

    let public_key = BytesN::<PUBLIC_KEY_LEN>::from_array(&env, &pk.try_into().unwrap());
    let factory = env.register(MockFactory, ());
    let account = env.register(PqAccount, PqAccountArgs::__constructor(&factory, &public_key));
    let payload = BytesN::<32>::from_array(&env, &payload.try_into().unwrap());
    let signature = BytesN::<SIGNATURE_LEN>::from_array(&env, &sig.try_into().unwrap());

    assert_eq!(
        env.try_invoke_contract_check_auth::<Error>(
            &account,
            &payload,
            signature.into_val(&env),
            &vec![&env],
        ),
        Ok(())
    );
}

#[test]
#[should_panic]
fn rotate_key_requires_auth() {
    let env = Env::default();
    let (_, account) = setup(&env, &keypair(0));
    PqAccountClient::new(&env, &account).rotate_key(&public_key(&env, &keypair(1)));
}

// ---------------------------------------------------------------- agents

fn raw_signature(
    env: &Env,
    signer: &ExpandedSigningKey<MlDsa65>,
    payload: &BytesN<32>,
    context: &[u8],
) -> BytesN<SIGNATURE_LEN> {
    let signature = signer
        .sign_deterministic(payload.to_array().as_slice(), context)
        .unwrap();
    BytesN::from_array(env, &signature.encode().into())
}

fn agent_sign(
    env: &Env,
    agent: &ExpandedSigningKey<MlDsa65>,
    payload: &BytesN<32>,
    context: &[u8],
) -> Val {
    AgentSignature {
        agent: key_hash(env, &public_key(env, agent)),
        signature: raw_signature(env, agent, payload, context),
    }
    .into_val(env)
}

fn call(env: &Env, contract: &Address, name: &str, args: Vec<Val>) -> Context {
    Context::Contract(ContractContext {
        contract: contract.clone(),
        fn_name: Symbol::new(env, name),
        args,
    })
}

fn transfer(env: &Env, token: &Address, from: &Address, to: &Address, amount: i128) -> Context {
    call(
        env,
        token,
        "transfer",
        vec![env, from.into_val(env), to.into_val(env), amount.into_val(env)],
    )
}

struct AgentSetup {
    env: Env,
    account: Address,
    client: PqAccountClient<'static>,
    agent: ExpandedSigningKey<MlDsa65>,
    token: Address,
    other_token: Address,
}

/// A vault with one agent allowed 100 units of `token` per 100 ledgers,
/// valid for 1000 ledgers.
fn agent_setup(recipients: &[Address]) -> AgentSetup {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_sequence_number(1_000);
    let (_, account) = setup(&env, &keypair(0));
    let client = PqAccountClient::new(&env, &account);
    let token = Address::generate(&env);
    let other_token = Address::generate(&env);
    let agent = keypair(20);
    let mut list = Vec::new(&env);
    for r in recipients {
        list.push_back(r.clone());
    }
    client.add_agent(
        &public_key(&env, &agent),
        &vec![&env, AgentLimit { token: token.clone(), amount: 100 }],
        &list,
        &100,
        &2_000,
    );
    AgentSetup { env, account, client, agent, token, other_token }
}

/// Runs the vault's `__check_auth` for `contexts`, signed by the agent.
fn check(s: &AgentSetup, contexts: Vec<Context>) -> Result<(), Result<AccountError, soroban_sdk::InvokeError>> {
    let payload = BytesN::random(&s.env);
    let signature = agent_sign(&s.env, &s.agent, &payload, AGENT_CONTEXT);
    s.env.try_invoke_contract_check_auth::<AccountError>(&s.account, &payload, signature, &contexts)
}

#[test]
fn agent_spends_within_its_limit_and_the_period_resets() {
    let s = agent_setup(&[]);
    let to = Address::generate(&s.env);
    let id = key_hash(&s.env, &public_key(&s.env, &s.agent));
    assert_eq!(s.client.agents(), vec![&s.env, id.clone()]);

    assert_eq!(check(&s, vec![&s.env, transfer(&s.env, &s.token, &s.account, &to, 60)]), Ok(()));
    assert_eq!(
        check(&s, vec![&s.env, transfer(&s.env, &s.token, &s.account, &to, 50)]),
        Err(Ok(AccountError::AgentLimitExceeded))
    );
    // Two transfers in one authorization count together.
    assert_eq!(
        check(
            &s,
            vec![
                &s.env,
                transfer(&s.env, &s.token, &s.account, &to, 30),
                transfer(&s.env, &s.token, &s.account, &to, 20),
            ]
        ),
        Err(Ok(AccountError::AgentLimitExceeded))
    );
    assert_eq!(check(&s, vec![&s.env, transfer(&s.env, &s.token, &s.account, &to, 40)]), Ok(()));
    assert_eq!(s.client.agent(&id).unwrap().spent, vec![&s.env, 100i128]);

    // A new period starts 100 ledgers after the first spend.
    s.env.ledger().set_sequence_number(1_100);
    assert_eq!(s.client.agent(&id).unwrap().spent, vec![&s.env, 0i128]);
    assert_eq!(check(&s, vec![&s.env, transfer(&s.env, &s.token, &s.account, &to, 100)]), Ok(()));
}

#[test]
fn agent_can_only_transfer_allowed_tokens_from_this_vault() {
    let s = agent_setup(&[]);
    let to = Address::generate(&s.env);
    let stranger = Address::generate(&s.env);
    assert_eq!(
        check(&s, vec![&s.env, transfer(&s.env, &s.other_token, &s.account, &to, 1)]),
        Err(Ok(AccountError::AgentTokenNotAllowed))
    );
    assert_eq!(
        check(&s, vec![&s.env, transfer(&s.env, &s.token, &stranger, &to, 1)]),
        Err(Ok(AccountError::AgentActionNotAllowed))
    );
    for name in ["rotate_key", "add_agent", "revoke_agent", "approve", "burn"] {
        let args = vec![&s.env, s.account.into_val(&s.env), to.into_val(&s.env), 1i128.into_val(&s.env)];
        let target = if name == "approve" || name == "burn" { &s.token } else { &s.account };
        assert_eq!(
            check(&s, vec![&s.env, call(&s.env, target, name, args)]),
            Err(Ok(AccountError::AgentActionNotAllowed)),
            "{name}"
        );
    }
    assert_eq!(
        check(&s, vec![&s.env, transfer(&s.env, &s.token, &s.account, &to, 0)]),
        Err(Ok(AccountError::AgentActionNotAllowed))
    );
}

#[test]
fn agent_recipient_list_is_enforced() {
    let env_probe = Env::default();
    let allowed = Address::generate(&env_probe);
    let s = agent_setup(core::slice::from_ref(&allowed));
    let other = Address::generate(&s.env);
    assert_eq!(check(&s, vec![&s.env, transfer(&s.env, &s.token, &s.account, &allowed, 5)]), Ok(()));
    assert_eq!(
        check(&s, vec![&s.env, transfer(&s.env, &s.token, &s.account, &other, 5)]),
        Err(Ok(AccountError::AgentRecipientNotAllowed))
    );
}

#[test]
fn agent_expires() {
    let s = agent_setup(&[]);
    let to = Address::generate(&s.env);
    s.env.ledger().set_sequence_number(2_000);
    assert_eq!(check(&s, vec![&s.env, transfer(&s.env, &s.token, &s.account, &to, 1)]), Ok(()));
    s.env.ledger().set_sequence_number(2_001);
    assert_eq!(
        check(&s, vec![&s.env, transfer(&s.env, &s.token, &s.account, &to, 1)]),
        Err(Ok(AccountError::AgentExpired))
    );
}

#[test]
fn agent_signature_must_be_made_by_the_agent_with_the_agent_context() {
    let s = agent_setup(&[]);
    let to = Address::generate(&s.env);
    let ctx = vec![&s.env, transfer(&s.env, &s.token, &s.account, &to, 1)];
    let payload = BytesN::random(&s.env);
    let id = key_hash(&s.env, &public_key(&s.env, &s.agent));

    // Signed with the owner context string instead of the agent one.
    assert_eq!(
        s.env.try_invoke_contract_check_auth::<Error>(&s.account, &payload, agent_sign(&s.env, &s.agent, &payload, CONTEXT), &ctx),
        Err(Ok(invalid_signature()))
    );
    // Another key claiming the agent's id.
    let forged: Val = AgentSignature { agent: id, signature: raw_signature(&s.env, &keypair(21), &payload, AGENT_CONTEXT) }.into_val(&s.env);
    assert_eq!(
        s.env.try_invoke_contract_check_auth::<Error>(&s.account, &payload, forged, &ctx),
        Err(Ok(invalid_signature()))
    );
    // An unknown agent id.
    assert_eq!(
        s.env.try_invoke_contract_check_auth::<AccountError>(&s.account, &payload, agent_sign(&s.env, &keypair(22), &payload, AGENT_CONTEXT), &ctx),
        Err(Ok(AccountError::UnknownAgent))
    );
    // The owner key cannot pose as an agent, and an agent key is not an owner key.
    assert_eq!(
        s.env.try_invoke_contract_check_auth::<Error>(&s.account, &payload, sign(&s.env, &s.agent, &payload, AGENT_CONTEXT), &ctx),
        Err(Ok(invalid_signature()))
    );
    // Something that is neither kind of signature.
    assert_eq!(
        s.env.try_invoke_contract_check_auth::<AccountError>(&s.account, &payload, 7u32.into_val(&s.env), &ctx),
        Err(Ok(AccountError::BadSignature))
    );
}

#[test]
fn revoked_agent_is_refused() {
    let s = agent_setup(&[]);
    let to = Address::generate(&s.env);
    let id = key_hash(&s.env, &public_key(&s.env, &s.agent));
    s.client.revoke_agent(&id);
    assert_eq!(s.client.agents(), Vec::new(&s.env));
    assert_eq!(s.client.agent(&id), None);
    assert_eq!(
        check(&s, vec![&s.env, transfer(&s.env, &s.token, &s.account, &to, 1)]),
        Err(Ok(AccountError::UnknownAgent))
    );
    assert_eq!(s.client.try_revoke_agent(&id), Err(Ok(AccountError::UnknownAgent)));
}

#[test]
fn add_agent_validates_the_policy() {
    let s = agent_setup(&[]);
    let env = &s.env;
    let limit = |amount: i128| vec![env, AgentLimit { token: s.token.clone(), amount }];
    let none: Vec<Address> = Vec::new(env);
    let pk = public_key(env, &keypair(30));

    assert_eq!(s.client.try_add_agent(&public_key(env, &keypair(0)), &limit(1), &none, &10, &1_500), Err(Ok(AccountError::AgentIsOwner)));
    assert_eq!(s.client.try_add_agent(&public_key(env, &s.agent), &limit(1), &none, &10, &1_500), Err(Ok(AccountError::AgentExists)));
    assert_eq!(s.client.try_add_agent(&pk, &limit(0), &none, &10, &1_500), Err(Ok(AccountError::InvalidAgentPolicy)));
    assert_eq!(s.client.try_add_agent(&pk, &Vec::new(env), &none, &10, &1_500), Err(Ok(AccountError::InvalidAgentPolicy)));
    assert_eq!(s.client.try_add_agent(&pk, &limit(1), &none, &0, &1_500), Err(Ok(AccountError::InvalidAgentPolicy)));
    assert_eq!(s.client.try_add_agent(&pk, &limit(1), &none, &10, &1_000), Err(Ok(AccountError::InvalidAgentPolicy)));
    assert_eq!(s.client.try_add_agent(&pk, &limit(1), &none, &10, &(1_000 + crate::MAX_AGENT_LIFETIME + 1)), Err(Ok(AccountError::InvalidAgentPolicy)));
    let twice = vec![env, AgentLimit { token: s.token.clone(), amount: 1 }, AgentLimit { token: s.token.clone(), amount: 2 }];
    assert_eq!(s.client.try_add_agent(&pk, &twice, &none, &10, &1_500), Err(Ok(AccountError::InvalidAgentPolicy)));

    for i in 1..MAX_AGENTS {
        s.client.add_agent(&public_key(env, &keypair(40 + i as u8)), &limit(1), &none, &10, &1_500);
    }
    assert_eq!(s.client.try_add_agent(&pk, &limit(1), &none, &10, &1_500), Err(Ok(AccountError::TooManyAgents)));

    // An agent key cannot become the owner key.
    assert_eq!(s.client.try_rotate_key(&public_key(env, &s.agent)), Err(Ok(AccountError::AgentIsOwner)));
}

#[test]
fn owner_signature_still_works_with_agents() {
    let s = agent_setup(&[]);
    let payload = BytesN::random(&s.env);
    let to = Address::generate(&s.env);
    // The owner is not bound by agent limits.
    assert_eq!(
        s.env.try_invoke_contract_check_auth::<Error>(
            &s.account,
            &payload,
            sign(&s.env, &keypair(0), &payload, CONTEXT),
            &vec![&s.env, transfer(&s.env, &s.token, &s.account, &to, 1_000_000)],
        ),
        Ok(())
    );
}

#[test]
#[should_panic]
fn add_agent_requires_the_owner() {
    let env = Env::default();
    let (_, account) = setup(&env, &keypair(0));
    let token = Address::generate(&env);
    PqAccountClient::new(&env, &account).add_agent(
        &public_key(&env, &keypair(20)),
        &vec![&env, AgentLimit { token, amount: 1 }],
        &Vec::new(&env),
        &10,
        &100,
    );
}

// `agent_signature.txt` is produced by the wallet code, including the
// encoding of the `AgentSignature` value, and must work here unchanged.
#[test]
fn wallet_agent_signature_verifies() {
    use soroban_sdk::{xdr::{Limits, ReadXdr, ScVal}, TryFromVal};
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_sequence_number(1_000);
    let mut lines = include_str!("fixtures/agent_signature.txt").lines();
    let owner = from_hex(lines.next().unwrap());
    let agent = from_hex(lines.next().unwrap());
    let payload = from_hex(lines.next().unwrap());
    let signature = ScVal::from_xdr_base64(lines.next().unwrap(), Limits::none()).unwrap();

    let owner = BytesN::<PUBLIC_KEY_LEN>::from_array(&env, &owner.try_into().unwrap());
    let agent = BytesN::<PUBLIC_KEY_LEN>::from_array(&env, &agent.try_into().unwrap());
    let factory = env.register(MockFactory, ());
    let account = env.register(PqAccount, PqAccountArgs::__constructor(&factory, &owner));
    let token = Address::generate(&env);
    PqAccountClient::new(&env, &account).add_agent(
        &agent,
        &vec![&env, AgentLimit { token: token.clone(), amount: 100 }],
        &Vec::new(&env),
        &100,
        &2_000,
    );

    let payload = BytesN::<32>::from_array(&env, &payload.try_into().unwrap());
    let signature = Val::try_from_val(&env, &signature).unwrap();
    let to = Address::generate(&env);
    assert_eq!(
        env.try_invoke_contract_check_auth::<AccountError>(
            &account,
            &payload,
            signature,
            &vec![&env, transfer(&env, &token, &account, &to, 40)],
        ),
        Ok(())
    );
}

fn has_auth_agent(s: &AgentSetup) -> bool {
    s.env
        .as_contract(&s.account, || s.env.storage().instance().has(&crate::DataKey::AuthAgent))
}

#[test]
fn agent_can_swap_and_move_liquidity_within_its_limit() {
    let s = agent_setup(&[]);
    let pool = Address::generate(&s.env);
    let stranger = Address::generate(&s.env);
    let swap = |account: &Address, amount: i128| {
        vec![
            &s.env,
            call(
                &s.env,
                &pool,
                "swap",
                vec![&s.env, account.into_val(&s.env), s.token.into_val(&s.env), amount.into_val(&s.env), 1i128.into_val(&s.env)],
            ),
            transfer(&s.env, &s.token, &s.account, &pool, amount),
        ]
    };
    // What the pool takes counts against the limit like any send.
    assert_eq!(check(&s, swap(&s.account, 60)), Ok(()));
    assert_eq!(check(&s, swap(&s.account, 50)), Err(Ok(AccountError::AgentLimitExceeded)));
    // Only for this vault.
    assert_eq!(check(&s, swap(&stranger, 10)), Err(Ok(AccountError::AgentActionNotAllowed)));
    let four = |a: &Address| vec![&s.env, a.into_val(&s.env), 1i128.into_val(&s.env), 0i128.into_val(&s.env), 0i128.into_val(&s.env)];
    // Taking liquidity out moves nothing out of the vault.
    assert_eq!(check(&s, vec![&s.env, call(&s.env, &pool, "withdraw", four(&s.account))]), Ok(()));
    assert_eq!(
        check(
            &s,
            vec![
                &s.env,
                call(&s.env, &pool, "deposit", four(&s.account)),
                transfer(&s.env, &s.token, &s.account, &pool, 40),
            ]
        ),
        Ok(())
    );
    assert_eq!(s.client.agent(&key_hash(&s.env, &public_key(&s.env, &s.agent))).unwrap().spent, vec![&s.env, 100i128]);
    assert_eq!(
        check(&s, vec![&s.env, call(&s.env, &pool, "withdraw", four(&stranger))]),
        Err(Ok(AccountError::AgentActionNotAllowed))
    );
    // The vault's own functions of those names are not pool calls.
    assert_eq!(
        check(&s, vec![&s.env, call(&s.env, &s.account, "withdraw", four(&s.account))]),
        Err(Ok(AccountError::AgentActionNotAllowed))
    );
}

#[test]
fn agent_with_a_recipient_list_swaps_only_in_a_listed_pool() {
    let env_probe = Env::default();
    let friend = Address::generate(&env_probe);
    let s = agent_setup(core::slice::from_ref(&friend));
    let pool = Address::generate(&s.env);
    let ctx = vec![
        &s.env,
        call(
            &s.env,
            &pool,
            "swap",
            vec![&s.env, s.account.into_val(&s.env), s.token.into_val(&s.env), 10i128.into_val(&s.env), 1i128.into_val(&s.env)],
        ),
        transfer(&s.env, &s.token, &s.account, &pool, 10),
    ];
    assert_eq!(check(&s, ctx), Err(Ok(AccountError::AgentRecipientNotAllowed)));
}

#[test]
fn agent_plans_are_checked_against_its_policy() {
    let s = agent_setup(&[]);
    let to = Address::generate(&s.env);
    let recurring = |token: &Address, amount: i128| {
        vec![
            &s.env,
            call(
                &s.env,
                &s.account,
                "add_recurring",
                vec![
                    &s.env,
                    token.into_val(&s.env),
                    to.into_val(&s.env),
                    amount.into_val(&s.env),
                    60u64.into_val(&s.env),
                    0u64.into_val(&s.env),
                    0u32.into_val(&s.env),
                ],
            ),
        ]
    };
    assert!(!has_auth_agent(&s));
    assert_eq!(check(&s, recurring(&s.token, 150)), Err(Ok(AccountError::AgentLimitExceeded)));
    assert_eq!(check(&s, recurring(&s.other_token, 10)), Err(Ok(AccountError::AgentTokenNotAllowed)));
    assert_eq!(check(&s, recurring(&s.token, 100)), Ok(()));
    // Setting up a plan spends nothing yet; the vault notes which agent signed.
    assert!(has_auth_agent(&s));
    assert_eq!(s.client.agent(&key_hash(&s.env, &public_key(&s.env, &s.agent))).unwrap().spent, vec![&s.env, 0i128]);

    let order = |amount: i128| {
        vec![
            &s.env,
            call(
                &s.env,
                &s.account,
                "place_order",
                vec![
                    &s.env,
                    to.into_val(&s.env),
                    s.token.into_val(&s.env),
                    amount.into_val(&s.env),
                    1i128.into_val(&s.env),
                    0u64.into_val(&s.env),
                ],
            ),
        ]
    };
    assert_eq!(check(&s, order(101)), Err(Ok(AccountError::AgentLimitExceeded)));
    assert_eq!(check(&s, order(100)), Ok(()));

    // It may not stop plans it did not set up.
    for name in ["cancel_recurring", "cancel_order"] {
        assert_eq!(
            check(&s, vec![&s.env, call(&s.env, &s.account, name, vec![&s.env, 1u64.into_val(&s.env)])]),
            Err(Ok(AccountError::AgentActionNotAllowed)),
            "{name}"
        );
    }

    // The owner signing clears the note, so owner plans are never the agent's.
    let payload = BytesN::random(&s.env);
    assert_eq!(
        s.env.try_invoke_contract_check_auth::<Error>(
            &s.account,
            &payload,
            sign(&s.env, &keypair(0), &payload, CONTEXT),
            &vec![&s.env],
        ),
        Ok(())
    );
    assert!(!has_auth_agent(&s));
}

#[test]
fn agent_with_a_recipient_list_plans_only_for_listed_recipients() {
    let env_probe = Env::default();
    let friend = Address::generate(&env_probe);
    let s = agent_setup(core::slice::from_ref(&friend));
    let stranger = Address::generate(&s.env);
    let recurring = |to: &Address| {
        vec![
            &s.env,
            call(
                &s.env,
                &s.account,
                "add_recurring",
                vec![
                    &s.env,
                    s.token.into_val(&s.env),
                    to.into_val(&s.env),
                    10i128.into_val(&s.env),
                    60u64.into_val(&s.env),
                    0u64.into_val(&s.env),
                    0u32.into_val(&s.env),
                ],
            ),
        ]
    };
    assert_eq!(check(&s, recurring(&stranger)), Err(Ok(AccountError::AgentRecipientNotAllowed)));
}
