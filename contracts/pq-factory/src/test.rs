extern crate std;

use ml_dsa::{ExpandedSigningKey, MlDsa65};
use soroban_sdk::{
    testutils::{Address as _, BytesN as _, Events as _, Ledger as _},
    token::StellarAssetClient,
    token::TokenClient,
    vec, Address, Bytes, BytesN, Env, Vec,
};

use crate::{Change, FactoryError, PqFactory, PqFactoryArgs, PqFactoryClient, PUBLIC_KEY_LEN};

const DAY: u64 = 24 * 60 * 60;

mod account {
    soroban_sdk::contractimport!(file = "../target/wasm32v1-none/release/pq_account.wasm");
}

mod treasury {
    soroban_sdk::contractimport!(file = "../target/wasm32v1-none/release/pq_treasury.wasm");
}

fn public_key(env: &Env, seed: u8) -> BytesN<PUBLIC_KEY_LEN> {
    let signer = ExpandedSigningKey::<MlDsa65>::from_seed(&[seed; 32].into());
    BytesN::from_array(env, &signer.verifying_key().encode().into())
}

fn hash(env: &Env, public_key: &BytesN<PUBLIC_KEY_LEN>) -> BytesN<32> {
    let bytes: Bytes = public_key.clone().into();
    env.crypto().sha256(&bytes).to_bytes()
}

fn setup(env: &Env) -> PqFactoryClient<'_> {
    let wasm = env.deployer().upload_contract_wasm(account::WASM);
    let treasury_wasm = env.deployer().upload_contract_wasm(treasury::WASM);
    let id = env.register(
        PqFactory,
        PqFactoryArgs::__constructor(&wasm, &treasury_wasm, &keys(env, &[101, 102, 103]), &2, &DAY),
    );
    PqFactoryClient::new(env, &id)
}

#[test]
fn deploy_is_deterministic_and_idempotent() {
    let env = Env::default();
    let factory = setup(&env);
    let pk = public_key(&env, 0);

    let predicted = factory.predict(&pk);
    let account = factory.deploy(&pk);
    assert_eq!(account, predicted);
    assert_eq!(factory.deploy(&pk), account);
    assert_eq!(factory.account_of(&hash(&env, &pk)), Some(account.clone()));
    assert!(factory.is_account(&account));

    let acc = account::Client::new(&env, &account);
    assert_eq!(acc.public_key(), pk);
    assert_eq!(acc.factory(), factory.address);

    let other = factory.deploy(&public_key(&env, 1));
    assert_ne!(other, account);
}

#[test]
fn rotation_moves_the_index_and_retires_the_old_key() {
    let env = Env::default();
    env.mock_all_auths();
    let factory = setup(&env);
    let old = public_key(&env, 0);
    let new = public_key(&env, 1);
    let account = factory.deploy(&old);

    account::Client::new(&env, &account).rotate_key(&new);

    assert_eq!(factory.account_of(&hash(&env, &old)), None);
    assert_eq!(factory.account_of(&hash(&env, &new)), Some(account.clone()));
    assert_eq!(
        factory.try_deploy(&old),
        Err(Ok(FactoryError::KeyRetired))
    );
    // Deploying the new key returns the existing account, not a second one.
    assert_eq!(factory.deploy(&new), account);
}

#[test]
fn rotation_to_a_key_in_use_fails() {
    let env = Env::default();
    env.mock_all_auths();
    let factory = setup(&env);
    let a = factory.deploy(&public_key(&env, 0));
    factory.deploy(&public_key(&env, 1));
    assert!(account::Client::new(&env, &a)
        .try_rotate_key(&public_key(&env, 1))
        .is_err());
}

#[test]
fn reindex_rejects_strangers() {
    let env = Env::default();
    env.mock_all_auths();
    let factory = setup(&env);
    let pk = public_key(&env, 0);
    factory.deploy(&pk);
    let stranger = Address::generate(&env);
    assert_eq!(
        factory.try_reindex(&stranger, &hash(&env, &pk), &hash(&env, &public_key(&env, 1))),
        Err(Ok(FactoryError::NotAnAccount))
    );
}

#[test]
fn migrate_moves_all_tokens_under_one_auth() {
    let env = Env::default();
    env.mock_all_auths();
    let factory = setup(&env);
    let account = factory.deploy(&public_key(&env, 0));
    let user = Address::generate(&env);

    let admin = Address::generate(&env);
    let xlm = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let usdc = env.register_stellar_asset_contract_v2(admin).address();
    StellarAssetClient::new(&env, &xlm).mint(&user, &1_000);
    StellarAssetClient::new(&env, &usdc).mint(&user, &500);

    factory.migrate(
        &user,
        &account,
        &vec![&env, xlm.clone(), usdc.clone()],
        &vec![&env, 900, 500],
    );
    // `auths` reports the last invocation, so check it before reading balances.
    let auths = env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, user);

    assert_eq!(TokenClient::new(&env, &xlm).balance(&account), 900);
    assert_eq!(TokenClient::new(&env, &xlm).balance(&user), 100);
    assert_eq!(TokenClient::new(&env, &usdc).balance(&account), 500);
}

#[test]
fn migrate_only_into_kikko_accounts() {
    let env = Env::default();
    env.mock_all_auths();
    let factory = setup(&env);
    let user = Address::generate(&env);
    let xlm = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    assert_eq!(
        factory.try_migrate(
            &user,
            &Address::generate(&env),
            &vec![&env, xlm],
            &vec![&env, 1],
        ),
        Err(Ok(FactoryError::NotAnAccount))
    );
}

fn keys(env: &Env, seeds: &[u8]) -> Vec<BytesN<PUBLIC_KEY_LEN>> {
    let mut v = Vec::new(env);
    for s in seeds {
        v.push_back(public_key(env, *s));
    }
    v
}

#[test]
fn treasury_deploy_is_deterministic_and_recorded() {
    let env = Env::default();
    let factory = setup(&env);
    let salt = BytesN::random(&env);

    let predicted = factory.predict_treasury(&salt);
    let t = factory.deploy_treasury(&keys(&env, &[1, 2, 3]), &2, &salt);
    assert!(!env.events().all().events().is_empty());
    assert_eq!(t, predicted);
    assert!(factory.is_treasury(&t));
    assert!(!factory.is_account(&t));
    assert!(!factory.is_treasury(&factory.deploy(&public_key(&env, 9))));

    let client = treasury::Client::new(&env, &t);
    assert_eq!(client.threshold(), 2);
    assert_eq!(client.factory(), factory.address);
    let mut expected = std::vec![hash(&env, &public_key(&env, 1)), hash(&env, &public_key(&env, 2)), hash(&env, &public_key(&env, 3))];
    expected.sort();
    let mut got: std::vec::Vec<BytesN<32>> = client.signers().iter().collect();
    got.sort();
    assert_eq!(got, expected);

    // The same salt cannot be used twice.
    assert_eq!(
        factory.try_deploy_treasury(&keys(&env, &[4, 5]), &1, &salt),
        Err(Ok(FactoryError::TreasuryExists))
    );
    // A treasury's salt can never collide with a vault's.
    assert_ne!(factory.predict_treasury(&hash(&env, &public_key(&env, 9))), factory.predict(&public_key(&env, 9)));
}

#[test]
fn treasury_with_a_bad_config_is_not_deployed() {
    let env = Env::default();
    let factory = setup(&env);
    assert!(factory.try_deploy_treasury(&keys(&env, &[1, 2]), &3, &BytesN::random(&env)).is_err());
    assert!(factory.try_deploy_treasury(&keys(&env, &[1, 2]), &0, &BytesN::random(&env)).is_err());
    assert!(factory.try_deploy_treasury(&keys(&env, &[1, 1]), &1, &BytesN::random(&env)).is_err());
}

#[test]
fn treasury_membership_changes_are_published() {
    let env = Env::default();
    env.mock_all_auths();
    let factory = setup(&env);
    let t = factory.deploy_treasury(&keys(&env, &[1, 2]), &1, &BytesN::random(&env));
    // The treasury reports its own changes; the factory accepts them.
    treasury::Client::new(&env, &t).add_signer(&public_key(&env, 3));
    assert_eq!(treasury::Client::new(&env, &t).signers().len(), 3);

    // Nobody else can report changes for a treasury, and non-treasuries cannot report.
    let stranger = Address::generate(&env);
    assert_eq!(
        factory.try_treasury_member(&stranger, &hash(&env, &public_key(&env, 5)), &true),
        Err(Ok(FactoryError::NotATreasury))
    );
}

#[test]
#[should_panic]
fn treasury_member_requires_the_treasury() {
    let env = Env::default();
    let factory = setup(&env);
    let t = factory.deploy_treasury(&keys(&env, &[1, 2]), &1, &BytesN::random(&env));
    factory.treasury_member(&t, &hash(&env, &public_key(&env, 5)), &true);
}

#[test]
fn migrate_into_a_treasury() {
    let env = Env::default();
    env.mock_all_auths();
    let factory = setup(&env);
    let t = factory.deploy_treasury(&keys(&env, &[1, 2]), &2, &BytesN::random(&env));
    let admin = Address::generate(&env);
    let token = env.register_stellar_asset_contract_v2(admin).address();
    let classic = Address::generate(&env);
    StellarAssetClient::new(&env, &token).mint(&classic, &500);

    factory.migrate(&classic, &t, &vec![&env, token.clone()], &vec![&env, 200i128]);
    assert_eq!(TokenClient::new(&env, &token).balance(&t), 200);
}

#[test]
fn only_the_admin_changes_the_code_new_vaults_get() {
    let env = Env::default();
    let factory = setup(&env);
    let wasm = factory.account_wasm();
    let change = Change::AccountWasm(BytesN::random(&env));

    assert!(factory.try_propose_change(&change).is_err());
    assert_eq!(factory.pending_change(), None);
    env.mock_all_auths();
    factory.propose_change(&change);
    assert_eq!(env.auths()[0].0, factory.admin());
    // Announced, not in effect.
    assert_eq!(factory.account_wasm(), wasm);
}

#[test]
fn the_admin_is_a_multisig_the_factory_made() {
    let env = Env::default();
    let factory = setup(&env);
    let admin = factory.admin();
    assert!(factory.is_treasury(&admin));
    let client = treasury::Client::new(&env, &admin);
    assert_eq!(client.threshold(), 2);
    assert_eq!(client.signers().len(), 3);
    assert_eq!(factory.delay(), DAY);
}

#[test]
#[should_panic]
fn one_key_cannot_be_the_admin() {
    let env = Env::default();
    let wasm = env.deployer().upload_contract_wasm(account::WASM);
    let treasury_wasm = env.deployer().upload_contract_wasm(treasury::WASM);
    env.register(
        PqFactory,
        PqFactoryArgs::__constructor(&wasm, &treasury_wasm, &keys(&env, &[101, 102]), &1, &DAY),
    );
}

#[test]
fn new_code_waits_before_vaults_get_it() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_800_000_000);
    let factory = setup(&env);
    let old = factory.account_wasm();
    let new = BytesN::random(&env);
    assert_eq!(factory.try_finish_change(), Err(Ok(FactoryError::NoChange)));

    let ready_at = factory.propose_change(&Change::AccountWasm(new.clone()));
    assert_eq!(ready_at, 1_800_000_000 + DAY);
    assert_eq!(factory.pending_change().unwrap().ready_at, ready_at);
    // A second change cannot slip in behind the announced one.
    assert_eq!(
        factory.try_propose_change(&Change::AccountWasm(BytesN::random(&env))),
        Err(Ok(FactoryError::ChangeUnderWay))
    );

    env.ledger().set_timestamp(ready_at - 1);
    assert_eq!(factory.try_finish_change(), Err(Ok(FactoryError::TooEarly)));
    assert_eq!(factory.account_wasm(), old);

    // Anyone can finish it: nothing is left to decide.
    env.ledger().set_timestamp(ready_at);
    env.set_auths(&[]);
    factory.finish_change();
    assert_eq!(factory.account_wasm(), new);
    assert_eq!(factory.pending_change(), None);
}

#[test]
fn the_admin_can_withdraw_a_change() {
    let env = Env::default();
    env.mock_all_auths();
    let factory = setup(&env);
    let old = factory.account_wasm();
    assert_eq!(factory.try_cancel_change(), Err(Ok(FactoryError::NoChange)));
    let ready_at = factory.propose_change(&Change::AccountWasm(BytesN::random(&env)));

    env.set_auths(&[]);
    assert!(factory.try_cancel_change().is_err());
    env.mock_all_auths();
    factory.cancel_change();
    env.ledger().set_timestamp(ready_at);
    assert_eq!(factory.try_finish_change(), Err(Ok(FactoryError::NoChange)));
    assert_eq!(factory.account_wasm(), old);
}

#[test]
fn the_admin_hands_over_only_to_another_multisig() {
    let env = Env::default();
    env.mock_all_auths();
    let factory = setup(&env);
    let old = factory.admin();

    // Not a plain address, not a vault, not a treasury one key controls.
    for bad in [Address::generate(&env), factory.deploy(&public_key(&env, 1))] {
        assert_eq!(
            factory.try_propose_change(&Change::Admin(bad)),
            Err(Ok(FactoryError::NotATreasury))
        );
    }
    let single = factory.deploy_treasury(&keys(&env, &[1, 2]), &1, &BytesN::random(&env));
    assert_eq!(
        factory.try_propose_change(&Change::Admin(single)),
        Err(Ok(FactoryError::AdminNeedsTwoKeys))
    );

    let next = factory.deploy_treasury(&keys(&env, &[1, 2, 3]), &2, &BytesN::random(&env));
    let ready_at = factory.propose_change(&Change::Admin(next.clone()));
    assert_eq!(factory.admin(), old);
    env.ledger().set_timestamp(ready_at);
    factory.finish_change();
    assert_eq!(factory.admin(), next);
    factory.propose_change(&Change::AccountWasm(BytesN::random(&env)));
    assert_eq!(env.auths()[0].0, next);
}

#[test]
fn an_admin_down_to_one_key_can_change_nothing() {
    let env = Env::default();
    env.mock_all_auths();
    let factory = setup(&env);
    treasury::Client::new(&env, &factory.admin()).set_threshold(&1);
    assert_eq!(
        factory.try_propose_change(&Change::AccountWasm(BytesN::random(&env))),
        Err(Ok(FactoryError::AdminNeedsTwoKeys))
    );
}
