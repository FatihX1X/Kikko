extern crate std;

use ml_dsa::{ExpandedSigningKey, MlDsa65};
use soroban_sdk::{
    contract, contractimpl,
    testutils::{BytesN as _, Events as _},
    vec, Address, BytesN, Env, Error, IntoVal, Val,
};

use crate::{
    key_hash, AccountError, PqAccount, PqAccountArgs, PqAccountClient, CONTEXT, PUBLIC_KEY_LEN,
    SIGNATURE_LEN,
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
