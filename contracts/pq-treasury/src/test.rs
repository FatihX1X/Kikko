extern crate std;

use ml_dsa::{ExpandedSigningKey, MlDsa65};
use soroban_sdk::{
    contract, contractimpl,
    testutils::{BytesN as _, Events as _},
    vec, Address, BytesN, Env, Error, IntoVal, Val, Vec,
};

use crate::{
    key_hash, Approval, PqTreasury, PqTreasuryArgs, PqTreasuryClient, TreasuryError, CONTEXT,
    MAX_SIGNERS, PUBLIC_KEY_LEN, SIGNATURE_LEN,
};

// Stands in for the factory: records membership notices.
#[contract]
struct MockFactory;

#[contractimpl]
impl MockFactory {
    pub fn treasury_member(env: Env, treasury: Address, signer: BytesN<32>, added: bool) {
        treasury.require_auth();
        let mut log: Vec<(BytesN<32>, bool)> =
            env.storage().instance().get(&0u32).unwrap_or(Vec::new(&env));
        log.push_back((signer, added));
        env.storage().instance().set(&0u32, &log);
    }
}

fn keypair(seed: u8) -> ExpandedSigningKey<MlDsa65> {
    ExpandedSigningKey::from_seed(&[seed; 32].into())
}

fn public_key(env: &Env, signer: &ExpandedSigningKey<MlDsa65>) -> BytesN<PUBLIC_KEY_LEN> {
    BytesN::from_array(env, &signer.verifying_key().encode().into())
}

fn id(env: &Env, signer: &ExpandedSigningKey<MlDsa65>) -> BytesN<32> {
    key_hash(env, &public_key(env, signer))
}

fn approval(
    env: &Env,
    signer: &ExpandedSigningKey<MlDsa65>,
    payload: &BytesN<32>,
    context: &[u8],
) -> Approval {
    let signature = signer
        .sign_deterministic(payload.to_array().as_slice(), context)
        .unwrap();
    Approval {
        signer: id(env, signer),
        signature: BytesN::<SIGNATURE_LEN>::from_array(env, &signature.encode().into()),
    }
}

/// Approvals from `signers`, sorted by signer id as the contract expects.
fn approvals(env: &Env, signers: &[&ExpandedSigningKey<MlDsa65>], payload: &BytesN<32>) -> Val {
    let mut list: std::vec::Vec<Approval> =
        signers.iter().map(|s| approval(env, s, payload, CONTEXT)).collect();
    list.sort_by(|a, b| a.signer.cmp(&b.signer));
    let mut out = Vec::new(env);
    for a in list {
        out.push_back(a);
    }
    out.into_val(env)
}

fn setup(env: &Env, seeds: &[u8], threshold: u32) -> (Address, Address) {
    let factory = env.register(MockFactory, ());
    let mut keys = Vec::new(env);
    for s in seeds {
        keys.push_back(public_key(env, &keypair(*s)));
    }
    let treasury = env.register(PqTreasury, PqTreasuryArgs::__constructor(&factory, &keys, &threshold));
    (factory, treasury)
}

fn invalid_signature() -> Error {
    Error::from_type_and_code(
        soroban_sdk::xdr::ScErrorType::Crypto,
        soroban_sdk::xdr::ScErrorCode::InvalidInput,
    )
}

fn check(env: &Env, treasury: &Address, payload: &BytesN<32>, signature: Val) -> Result<(), Result<TreasuryError, soroban_sdk::InvokeError>> {
    env.try_invoke_contract_check_auth::<TreasuryError>(treasury, payload, signature, &vec![env])
}

#[test]
fn two_of_three_approvals_pass() {
    let env = Env::default();
    let (_, treasury) = setup(&env, &[1, 2, 3], 2);
    let payload = BytesN::random(&env);
    for pair in [[1u8, 2], [1, 3], [2, 3]] {
        let (a, b) = (keypair(pair[0]), keypair(pair[1]));
        assert_eq!(check(&env, &treasury, &payload, approvals(&env, &[&a, &b], &payload)), Ok(()));
    }
    let (a, b, c) = (keypair(1), keypair(2), keypair(3));
    assert_eq!(check(&env, &treasury, &payload, approvals(&env, &[&a, &b, &c], &payload)), Ok(()));

    let client = PqTreasuryClient::new(&env, &treasury);
    assert_eq!(client.threshold(), 2);
    assert_eq!(client.signers().len(), 3);
    assert_eq!(client.signer_key(&id(&env, &a)), Some(public_key(&env, &a)));
}

#[test]
fn one_approval_is_not_enough() {
    let env = Env::default();
    let (_, treasury) = setup(&env, &[1, 2, 3], 2);
    let payload = BytesN::random(&env);
    assert_eq!(
        check(&env, &treasury, &payload, approvals(&env, &[&keypair(1)], &payload)),
        Err(Ok(TreasuryError::NotEnoughApprovals))
    );
    assert_eq!(
        check(&env, &treasury, &payload, Vec::<Approval>::new(&env).into_val(&env)),
        Err(Ok(TreasuryError::NotEnoughApprovals))
    );
}

#[test]
fn one_signer_cannot_count_twice() {
    let env = Env::default();
    let (_, treasury) = setup(&env, &[1, 2, 3], 2);
    let payload = BytesN::random(&env);
    let a = approval(&env, &keypair(1), &payload, CONTEXT);
    let twice: Val = vec![&env, a.clone(), a].into_val(&env);
    assert_eq!(check(&env, &treasury, &payload, twice), Err(Ok(TreasuryError::ApprovalsNotSorted)));

    // Valid approvals in the wrong order are refused too.
    let mut pair = std::vec![
        approval(&env, &keypair(1), &payload, CONTEXT),
        approval(&env, &keypair(2), &payload, CONTEXT),
    ];
    pair.sort_by(|a, b| b.signer.cmp(&a.signer));
    let reversed: Val = vec![&env, pair[0].clone(), pair[1].clone()].into_val(&env);
    assert_eq!(check(&env, &treasury, &payload, reversed), Err(Ok(TreasuryError::ApprovalsNotSorted)));
}

#[test]
fn outsiders_and_bad_signatures_fail() {
    let env = Env::default();
    let (_, treasury) = setup(&env, &[1, 2, 3], 2);
    let payload = BytesN::random(&env);
    let (a, outsider) = (keypair(1), keypair(9));
    assert_eq!(
        check(&env, &treasury, &payload, approvals(&env, &[&a, &outsider], &payload)),
        Err(Ok(TreasuryError::UnknownSigner))
    );

    // A member's signature made with another context (e.g. their vault's).
    let mut list = std::vec![
        approval(&env, &a, &payload, CONTEXT),
        approval(&env, &keypair(2), &payload, b"kikko:auth:v1"),
    ];
    list.sort_by(|x, y| x.signer.cmp(&y.signer));
    let wrong_context: Val = vec![&env, list[0].clone(), list[1].clone()].into_val(&env);
    assert_eq!(
        env.try_invoke_contract_check_auth::<Error>(&treasury, &payload, wrong_context, &vec![&env]),
        Err(Ok(invalid_signature()))
    );

    // Approvals of a different payload.
    let other = BytesN::random(&env);
    assert_eq!(
        env.try_invoke_contract_check_auth::<Error>(
            &treasury,
            &payload,
            approvals(&env, &[&a, &keypair(2)], &other),
            &vec![&env]
        ),
        Err(Ok(invalid_signature()))
    );

    // A member's id with someone else's signature.
    let mut forged = std::vec![
        approval(&env, &a, &payload, CONTEXT),
        Approval {
            signer: id(&env, &keypair(2)),
            signature: approval(&env, &outsider, &payload, CONTEXT).signature,
        },
    ];
    forged.sort_by(|x, y| x.signer.cmp(&y.signer));
    let forged: Val = vec![&env, forged[0].clone(), forged[1].clone()].into_val(&env);
    assert_eq!(
        env.try_invoke_contract_check_auth::<Error>(&treasury, &payload, forged, &vec![&env]),
        Err(Ok(invalid_signature()))
    );
}

#[test]
fn constructor_validates_the_config() {
    let env = Env::default();
    let factory = env.register(MockFactory, ());
    let keys = |seeds: &[u8]| {
        let mut v = Vec::new(&env);
        for s in seeds {
            v.push_back(public_key(&env, &keypair(*s)));
        }
        v
    };
    for (seeds, threshold) in [(&[1u8, 2][..], 0u32), (&[1, 2][..], 3), (&[][..], 1)] {
        let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            env.register(PqTreasury, PqTreasuryArgs::__constructor(&factory, &keys(seeds), &threshold))
        }));
        assert!(res.is_err(), "{seeds:?} {threshold}");
    }
    let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        env.register(PqTreasury, PqTreasuryArgs::__constructor(&factory, &keys(&[1, 1]), &1))
    }));
    assert!(res.is_err(), "duplicate signer");
    let eleven: std::vec::Vec<u8> = (1..=(MAX_SIGNERS as u8 + 1)).collect();
    let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        env.register(PqTreasury, PqTreasuryArgs::__constructor(&factory, &keys(&eleven), &1))
    }));
    assert!(res.is_err(), "too many signers");
}

#[test]
fn signer_changes_need_approval_and_reach_the_factory() {
    let env = Env::default();
    env.mock_all_auths();
    let (factory, treasury) = setup(&env, &[1, 2, 3], 2);
    let client = PqTreasuryClient::new(&env, &treasury);

    client.add_signer(&public_key(&env, &keypair(4)));
    assert!(!env.events().all().events().is_empty());
    assert_eq!(client.signers().len(), 4);
    assert_eq!(client.try_add_signer(&public_key(&env, &keypair(4))), Err(Ok(TreasuryError::SignerExists)));

    client.set_threshold(&3);
    assert_eq!(client.threshold(), 3);
    assert_eq!(client.try_set_threshold(&5), Err(Ok(TreasuryError::InvalidConfig)));
    assert_eq!(client.try_set_threshold(&0), Err(Ok(TreasuryError::InvalidConfig)));

    client.remove_signer(&id(&env, &keypair(1)));
    assert_eq!(client.signers().len(), 3);
    // Removing another would leave 2 signers for a threshold of 3.
    assert_eq!(
        client.try_remove_signer(&id(&env, &keypair(2))),
        Err(Ok(TreasuryError::WouldBreakThreshold))
    );
    assert_eq!(client.try_remove_signer(&id(&env, &keypair(9))), Err(Ok(TreasuryError::UnknownSigner)));

    client.replace_signer(&id(&env, &keypair(2)), &public_key(&env, &keypair(5)));
    assert_eq!(client.signer_key(&id(&env, &keypair(2))), None);
    assert_eq!(client.signer_key(&id(&env, &keypair(5))), Some(public_key(&env, &keypair(5))));
    assert_eq!(
        client.try_replace_signer(&id(&env, &keypair(3)), &public_key(&env, &keypair(4))),
        Err(Ok(TreasuryError::SignerExists))
    );

    let log: Vec<(BytesN<32>, bool)> = env.as_contract(&factory, || env.storage().instance().get(&0u32).unwrap());
    assert_eq!(
        log,
        vec![
            &env,
            (id(&env, &keypair(4)), true),
            (id(&env, &keypair(1)), false),
            (id(&env, &keypair(2)), false),
            (id(&env, &keypair(5)), true),
        ]
    );

    // The new set works: 3 of {3, 4, 5}; the removed keys do not count.
    let payload = BytesN::random(&env);
    let (k3, k4, k5, k1) = (keypair(3), keypair(4), keypair(5), keypair(1));
    assert_eq!(check(&env, &treasury, &payload, approvals(&env, &[&k3, &k4, &k5], &payload)), Ok(()));
    assert_eq!(
        check(&env, &treasury, &payload, approvals(&env, &[&k1, &k4, &k5], &payload)),
        Err(Ok(TreasuryError::UnknownSigner))
    );
}

#[test]
#[should_panic]
fn signer_changes_require_the_treasury() {
    let env = Env::default();
    let (_, treasury) = setup(&env, &[1, 2, 3], 2);
    PqTreasuryClient::new(&env, &treasury).add_signer(&public_key(&env, &keypair(4)));
}

#[test]
fn ten_of_ten_fits_the_transaction_budget() {
    let env = Env::default();
    let seeds: std::vec::Vec<u8> = (1..=MAX_SIGNERS as u8).collect();
    let (_, treasury) = setup(&env, &seeds, MAX_SIGNERS);
    let keys: std::vec::Vec<_> = seeds.iter().map(|s| keypair(*s)).collect();
    let refs: std::vec::Vec<_> = keys.iter().collect();
    let payload = BytesN::random(&env);
    let signature = approvals(&env, &refs, &payload);

    env.cost_estimate().budget().reset_unlimited();
    assert_eq!(check(&env, &treasury, &payload, signature), Ok(()));
    let cpu = env.cost_estimate().budget().cpu_instruction_cost();
    std::println!("10-of-10 check_auth: {cpu} instructions");
    // The network allows 400M per transaction; keep plenty of room for the
    // call being authorized.
    assert!(cpu < 60_000_000, "{cpu}");
}

fn from_hex(s: &str) -> std::vec::Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

// `treasury_signature.txt` is produced by the wallet code, including the
// encoding and ordering of the approvals, and must work here unchanged.
#[test]
fn wallet_approvals_verify() {
    use soroban_sdk::{xdr::{Limits, ReadXdr, ScVal}, TryFromVal};
    let env = Env::default();
    let lines: std::vec::Vec<&str> = include_str!("fixtures/treasury_signature.txt").lines().collect();
    let mut keys = Vec::new(&env);
    for line in &lines[..3] {
        keys.push_back(BytesN::<PUBLIC_KEY_LEN>::from_array(&env, &from_hex(line).try_into().unwrap()));
    }
    let payload = BytesN::<32>::from_array(&env, &from_hex(lines[3]).try_into().unwrap());
    let approvals = ScVal::from_xdr_base64(lines[4], Limits::none()).unwrap();
    let approvals = Val::try_from_val(&env, &approvals).unwrap();

    let factory = env.register(MockFactory, ());
    let treasury = env.register(PqTreasury, PqTreasuryArgs::__constructor(&factory, &keys, &2));
    assert_eq!(check(&env, &treasury, &payload, approvals), Ok(()));
}
