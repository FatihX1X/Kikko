extern crate std;

use ml_dsa::{ExpandedSigningKey, MlDsa65};
use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contractimpl,
    testutils::{Address as _, BytesN as _, Ledger as _},
    vec, Address, BytesN, Env, IntoVal, Symbol, Vec,
};

use crate::{
    key_hash, moving::CURRENT_FACTORY, AccountError, AgentLimit, PqAccount, PqAccountArgs,
    PqAccountClient, CONTEXT, PUBLIC_KEY_LEN, SIGNATURE_LEN,
};

const DAY: u64 = 24 * 60 * 60;

/// Stands in for the factory of the current deployment.
#[contract]
struct MockFactory;

#[contractimpl]
impl MockFactory {
    pub fn account_of(env: Env, key_hash: BytesN<32>) -> Option<Address> {
        env.storage().instance().get(&key_hash)
    }

    pub fn put(env: Env, key_hash: BytesN<32>, account: Address) {
        env.storage().instance().set(&key_hash, &account);
    }
}

struct S {
    env: Env,
    owner: ExpandedSigningKey<MlDsa65>,
    old: PqAccountClient<'static>,
    new: PqAccountClient<'static>,
    factory: MockFactoryClient<'static>,
    token: Address,
}

fn setup() -> S {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_800_000_000);
    let owner = ExpandedSigningKey::<MlDsa65>::from_seed(&[1; 32].into());
    let pk: BytesN<PUBLIC_KEY_LEN> =
        BytesN::from_array(&env, &owner.verifying_key().encode().into());
    let at = Address::from_str(&env, CURRENT_FACTORY);
    env.register_at(&at, MockFactory, ());
    let factory = MockFactoryClient::new(&env, &at);
    let vault = |f: &Address| {
        let a = env.register(PqAccount, PqAccountArgs::__constructor(f, &pk));
        PqAccountClient::new(&env, &a)
    };
    let old = vault(&Address::generate(&env));
    let new = vault(&at);
    factory.put(&key_hash(&env, &pk), &new.address);
    let token = Address::generate(&env);
    old.set_guard(&limits(&env, &token, 100), &DAY);
    S { owner, old, new, factory, token, env }
}

fn limits(env: &Env, token: &Address, amount: i128) -> Vec<AgentLimit> {
    vec![env, AgentLimit { token: token.clone(), amount }]
}

/// The owner signs one token call of the old vault.
fn sign(s: &S, name: &str, to: &Address, amount: i128) -> Result<(), AccountError> {
    let env = &s.env;
    let mut args = vec![
        env,
        s.old.address.into_val(env),
        to.into_val(env),
        amount.into_val(env),
    ];
    if name == "approve" {
        args.push_back(1_000u32.into_val(env));
    }
    let ctx = Context::Contract(ContractContext {
        contract: s.token.clone(),
        fn_name: Symbol::new(env, name),
        args,
    });
    let payload = BytesN::<32>::random(env);
    let sig = s
        .owner
        .sign_deterministic(payload.to_array().as_slice(), CONTEXT)
        .unwrap();
    let sig: BytesN<SIGNATURE_LEN> = BytesN::from_array(env, &sig.encode().into());
    env.try_invoke_contract_check_auth::<AccountError>(
        &s.old.address,
        &payload,
        sig.into_val(env),
        &vec![env, ctx],
    )
    .map_err(|e| e.unwrap())
}

const OVER: Result<(), AccountError> = Err(AccountError::GuardLimitExceeded);

#[test]
fn moving_to_the_own_new_vault_is_free_of_the_limit() {
    let s = setup();
    assert_eq!(s.old.successor(), Some(s.new.address.clone()));
    s.new.set_guard(&limits(&s.env, &s.token, 100), &DAY);
    assert_eq!(sign(&s, "transfer", &s.new.address, 5_000), Ok(()));
    // It used none of today's allowance, which still holds for everyone else.
    assert_eq!(s.old.guard().spent.get_unchecked(0), 0);
    let other = Address::generate(&s.env);
    assert_eq!(sign(&s, "transfer", &other, 101), OVER);
    assert_eq!(sign(&s, "transfer", &other, 100), Ok(()));
    // Only a plain transfer is free, not a permission to spend.
    assert_eq!(sign(&s, "approve", &s.new.address, 5_000), OVER);
}

#[test]
fn the_new_vault_must_hold_back_as_much() {
    let s = setup();
    assert_eq!(sign(&s, "transfer", &s.new.address, 5_000), OVER);
    s.new.set_guard(&limits(&s.env, &s.token, 101), &DAY);
    assert_eq!(sign(&s, "transfer", &s.new.address, 5_000), OVER);
    s.new.set_guard(&limits(&s.env, &s.token, 50), &DAY);
    assert_eq!(sign(&s, "transfer", &s.new.address, 5_000), Ok(()));
    // Not while a looser guard is on its way.
    s.new.set_guard(&Vec::new(&s.env), &0);
    assert_eq!(sign(&s, "transfer", &s.new.address, 5_000), OVER);
    s.new.cancel_guard_change();
    assert_eq!(sign(&s, "transfer", &s.new.address, 5_000), Ok(()));
}

#[test]
fn a_vault_of_another_key_is_not_a_successor() {
    let s = setup();
    s.new.set_guard(&limits(&s.env, &s.token, 100), &DAY);
    let pk = BytesN::<PUBLIC_KEY_LEN>::from_array(
        &s.env,
        &ExpandedSigningKey::<MlDsa65>::from_seed(&[2; 32].into()).verifying_key().encode().into(),
    );
    let other = s.env.register(PqAccount, PqAccountArgs::__constructor(&s.factory.address, &pk));
    s.factory.put(&key_hash(&s.env, &pk), &other);
    PqAccountClient::new(&s.env, &other).set_guard(&limits(&s.env, &s.token, 100), &DAY);
    assert_eq!(sign(&s, "transfer", &other, 5_000), OVER);
}
