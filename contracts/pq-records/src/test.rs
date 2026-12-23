extern crate std;

use ml_dsa::{ExpandedSigningKey, MlDsa65};
use soroban_sdk::{
    testutils::{Address as _, BytesN as _, Events as _, Ledger as _},
    vec, Address, Bytes, BytesN, Env, Vec,
};

use crate::{PqRecords, PqRecordsArgs, PqRecordsClient, RecordsError, MAX_SIGNERS_PER_DOCUMENT, PUBLIC_KEY_LEN};

mod account {
    soroban_sdk::contractimport!(file = "../target/wasm32v1-none/release/pq_account.wasm");
}
mod treasury {
    soroban_sdk::contractimport!(file = "../target/wasm32v1-none/release/pq_treasury.wasm");
}
mod factory {
    soroban_sdk::contractimport!(file = "../target/wasm32v1-none/release/pq_factory.wasm");
}

fn public_key(env: &Env, seed: u8) -> BytesN<PUBLIC_KEY_LEN> {
    let signer = ExpandedSigningKey::<MlDsa65>::from_seed(&[seed; 32].into());
    BytesN::from_array(env, &signer.verifying_key().encode().into())
}

fn hash(env: &Env, public_key: &BytesN<PUBLIC_KEY_LEN>) -> BytesN<32> {
    let bytes: Bytes = public_key.clone().into();
    env.crypto().sha256(&bytes).to_bytes()
}

struct Setup<'a> {
    env: Env,
    factory: factory::Client<'a>,
    records: PqRecordsClient<'a>,
}

/// Three admin keys for the factory; these tests never use them.
fn admin_keys(env: &Env) -> Vec<BytesN<1952>> {
    vec![env, public_key(env, 101), public_key(env, 102), public_key(env, 103)]
}

fn setup<'a>() -> Setup<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_sequence_number(500);
    env.ledger().set_timestamp(1_800_000_000);
    let account_wasm = env.deployer().upload_contract_wasm(account::WASM);
    let treasury_wasm = env.deployer().upload_contract_wasm(treasury::WASM);
    let factory_id = env.register(factory::WASM, (account_wasm, treasury_wasm, admin_keys(&env), 2u32, 86_400u64));
    let records_id = env.register(PqRecords, PqRecordsArgs::__constructor(&factory_id));
    Setup {
        factory: factory::Client::new(&env, &factory_id),
        records: PqRecordsClient::new(&env, &records_id),
        env,
    }
}

#[test]
fn a_vault_signs_a_document() {
    let s = setup();
    let pk = public_key(&s.env, 1);
    let vault = s.factory.deploy(&pk);
    let doc = BytesN::random(&s.env);

    let a = s.records.sign(&vault, &doc);
    assert!(!s.env.events().all().events().is_empty());
    assert_eq!(a.signer, vault);
    assert_eq!(a.ledger, 500);
    assert_eq!(a.timestamp, 1_800_000_000);
    assert_eq!(a.key_hash, Some(hash(&s.env, &pk)));
    assert_eq!(a.revoked_ledger, 0);
    assert_eq!(s.records.attestation(&doc, &vault), Some(a.clone()));
    assert_eq!(s.records.attestations(&doc), Vec::from_array(&s.env, [a]));
    assert_eq!(s.records.attestations(&BytesN::random(&s.env)).len(), 0);

    assert_eq!(s.records.try_sign(&vault, &doc), Err(Ok(RecordsError::AlreadySigned)));
}

#[test]
fn several_signers_and_a_treasury() {
    let s = setup();
    let doc = BytesN::random(&s.env);
    let v1 = s.factory.deploy(&public_key(&s.env, 1));
    let v2 = s.factory.deploy(&public_key(&s.env, 2));
    let mut keys = Vec::new(&s.env);
    keys.push_back(public_key(&s.env, 1));
    keys.push_back(public_key(&s.env, 2));
    let t = s.factory.deploy_treasury(&keys, &2, &BytesN::random(&s.env));

    s.records.sign(&v1, &doc);
    s.records.sign(&t, &doc);
    s.records.sign(&v2, &doc);
    let all = s.records.attestations(&doc);
    assert_eq!(all.len(), 3);
    assert_eq!(all.get_unchecked(0).signer, v1);
    assert_eq!(all.get_unchecked(1).signer, t);
    assert_eq!(all.get_unchecked(1).key_hash, None);
    assert_eq!(all.get_unchecked(2).signer, v2);
}

#[test]
fn only_kikko_accounts_can_sign() {
    let s = setup();
    let doc = BytesN::random(&s.env);
    let classic = Address::generate(&s.env);
    assert_eq!(s.records.try_sign(&classic, &doc), Err(Ok(RecordsError::NotKikkoAccount)));
}

#[test]
fn revoke_marks_the_record_and_allows_signing_again() {
    let s = setup();
    let vault = s.factory.deploy(&public_key(&s.env, 1));
    let doc = BytesN::random(&s.env);
    s.records.sign(&vault, &doc);

    s.env.ledger().set_sequence_number(600);
    s.records.revoke(&vault, &doc);
    assert_eq!(s.records.attestation(&doc, &vault).unwrap().revoked_ledger, 600);
    assert_eq!(s.records.try_revoke(&vault, &doc), Err(Ok(RecordsError::NotSigned)));
    assert_eq!(s.records.try_revoke(&vault, &BytesN::random(&s.env)), Err(Ok(RecordsError::NotSigned)));

    s.env.ledger().set_sequence_number(700);
    let again = s.records.sign(&vault, &doc);
    assert_eq!((again.ledger, again.revoked_ledger), (700, 0));
    // Signing again does not list the signer twice.
    assert_eq!(s.records.attestations(&doc).len(), 1);
}

#[test]
fn the_signer_list_is_bounded() {
    let s = setup();
    let doc = BytesN::random(&s.env);
    for seed in 0..MAX_SIGNERS_PER_DOCUMENT as u8 {
        let vault = s.factory.deploy(&public_key(&s.env, 10 + seed));
        s.records.sign(&vault, &doc);
    }
    let one_more = s.factory.deploy(&public_key(&s.env, 200));
    assert_eq!(s.records.try_sign(&one_more, &doc), Err(Ok(RecordsError::TooManySigners)));
}

#[test]
#[should_panic(expected = "Error(Auth, InvalidAction)")]
fn signing_requires_the_signer() {
    let env = Env::default();
    let account_wasm = env.deployer().upload_contract_wasm(account::WASM);
    let treasury_wasm = env.deployer().upload_contract_wasm(treasury::WASM);
    let factory_id = env.register(factory::WASM, (account_wasm, treasury_wasm, admin_keys(&env), 2u32, 86_400u64));
    let records_id = env.register(PqRecords, PqRecordsArgs::__constructor(&factory_id));
    let vault = factory::Client::new(&env, &factory_id).deploy(&public_key(&env, 1));
    PqRecordsClient::new(&env, &records_id).sign(&vault, &BytesN::random(&env));
}
