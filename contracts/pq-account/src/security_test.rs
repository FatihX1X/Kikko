extern crate std;

use ml_dsa::{ExpandedSigningKey, MlDsa65};
use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contractimpl,
    testutils::{Address as _, BytesN as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    vec, Address, Bytes, BytesN, Env, IntoVal, Symbol, Val, Vec,
};

use crate::{
    key_hash, AccountError, AgentLimit, AgentSignature, PqAccount, PqAccountArgs, PqAccountClient,
    AGENT_CONTEXT, CONTEXT, GUARD_PERIOD, MAX_DELAY, PUBLIC_KEY_LEN, SIGNATURE_LEN,
};

const DAY: u64 = 24 * 60 * 60;
const START: u64 = 1_800_000_000;

/// Stands in for the factory: records reindex calls and offers account code.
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

    pub fn account_wasm(env: Env) -> BytesN<32> {
        env.storage().instance().get(&1u32).unwrap()
    }

    pub fn set_wasm(env: Env, wasm: BytesN<32>) {
        env.storage().instance().set(&1u32, &wasm);
    }
}

fn keypair(seed: u8) -> ExpandedSigningKey<MlDsa65> {
    ExpandedSigningKey::from_seed(&[seed; 32].into())
}

fn public_key(env: &Env, signer: &ExpandedSigningKey<MlDsa65>) -> BytesN<PUBLIC_KEY_LEN> {
    BytesN::from_array(env, &signer.verifying_key().encode().into())
}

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
        vec![
            env,
            from.into_val(env),
            to.into_val(env),
            amount.into_val(env),
        ],
    )
}

struct S {
    env: Env,
    owner: ExpandedSigningKey<MlDsa65>,
    factory: Address,
    account: Address,
    client: PqAccountClient<'static>,
    xlm: Address,
    usdc: Address,
}

/// A vault holding 10,000 of each of two real tokens.
fn setup() -> S {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(START);
    env.ledger().set_sequence_number(1_000);
    let owner = keypair(0);
    let factory = env.register(MockFactory, ());
    let account = env.register(
        PqAccount,
        PqAccountArgs::__constructor(&factory, &public_key(&env, &owner)),
    );
    let client = PqAccountClient::new(&env, &account);
    let admin = Address::generate(&env);
    let xlm = env
        .register_stellar_asset_contract_v2(admin.clone())
        .address();
    let usdc = env.register_stellar_asset_contract_v2(admin).address();
    StellarAssetClient::new(&env, &xlm).mint(&account, &10_000);
    StellarAssetClient::new(&env, &usdc).mint(&account, &10_000);
    S {
        env,
        owner,
        factory,
        account,
        client,
        xlm,
        usdc,
    }
}

/// Turns on a guard of 100 XLM a day with a one-day delay.
fn guard(s: &S) {
    assert!(s.client.set_guard(
        &vec![
            &s.env,
            AgentLimit {
                token: s.xlm.clone(),
                amount: 100
            }
        ],
        &DAY
    ));
}

/// Runs `__check_auth` for `contexts`, signed by the owner.
fn owner_check(
    s: &S,
    contexts: Vec<Context>,
) -> Result<(), Result<AccountError, soroban_sdk::InvokeError>> {
    let payload = BytesN::random(&s.env);
    let signature: Val = raw_signature(&s.env, &s.owner, &payload, CONTEXT).into_val(&s.env);
    s.env
        .try_invoke_contract_check_auth::<AccountError>(&s.account, &payload, signature, &contexts)
}

fn later(s: &S, seconds: u64) {
    let t = s.env.ledger().timestamp();
    s.env.ledger().set_timestamp(t + seconds);
}

#[test]
fn without_a_guard_nothing_is_limited() {
    let s = setup();
    let to = Address::generate(&s.env);
    assert_eq!(
        owner_check(
            &s,
            vec![&s.env, transfer(&s.env, &s.xlm, &s.account, &to, 9_999)]
        ),
        Ok(())
    );
    assert_eq!(s.client.guard().limits.len(), 0);
}

#[test]
fn the_guard_lets_its_daily_allowance_out_and_refuses_more() {
    let s = setup();
    guard(&s);
    let to = Address::generate(&s.env);
    let send = |amount: i128| {
        owner_check(
            &s,
            vec![&s.env, transfer(&s.env, &s.xlm, &s.account, &to, amount)],
        )
    };

    assert_eq!(send(60), Ok(()));
    assert_eq!(send(41), Err(Ok(AccountError::GuardLimitExceeded)));
    assert_eq!(send(40), Ok(()));
    assert_eq!(s.client.guard().spent, vec![&s.env, 100]);
    assert_eq!(send(1), Err(Ok(AccountError::GuardLimitExceeded)));

    // Other tokens are not guarded.
    assert_eq!(
        owner_check(
            &s,
            vec![&s.env, transfer(&s.env, &s.usdc, &s.account, &to, 5_000)]
        ),
        Ok(())
    );

    // A new 24 hours starts over.
    later(&s, GUARD_PERIOD);
    assert_eq!(s.client.guard().spent, vec![&s.env, 0]);
    assert_eq!(send(100), Ok(()));
}

#[test]
fn one_authorization_is_charged_in_full() {
    let s = setup();
    guard(&s);
    let to = Address::generate(&s.env);
    // Two transfers under one signature, together over the allowance.
    let both = vec![
        &s.env,
        transfer(&s.env, &s.xlm, &s.account, &to, 60),
        transfer(&s.env, &s.xlm, &s.account, &to, 60),
    ];
    assert_eq!(
        owner_check(&s, both),
        Err(Ok(AccountError::GuardLimitExceeded))
    );
    assert_eq!(s.client.guard().spent, vec![&s.env, 0]);
}

#[test]
fn approvals_and_burns_count_too_but_not_money_coming_in() {
    let s = setup();
    guard(&s);
    let spender = Address::generate(&s.env);
    let approve = call(
        &s.env,
        &s.xlm,
        "approve",
        vec![
            &s.env,
            s.account.into_val(&s.env),
            spender.into_val(&s.env),
            80i128.into_val(&s.env),
            5_000u32.into_val(&s.env),
        ],
    );
    assert_eq!(owner_check(&s, vec![&s.env, approve]), Ok(()));
    let burn = call(
        &s.env,
        &s.xlm,
        "burn",
        vec![&s.env, s.account.into_val(&s.env), 30i128.into_val(&s.env)],
    );
    assert_eq!(
        owner_check(&s, vec![&s.env, burn]),
        Err(Ok(AccountError::GuardLimitExceeded))
    );

    // A transfer from someone else (e.g. the pool paying the vault) is not an outflow.
    let other = Address::generate(&s.env);
    assert_eq!(
        owner_check(
            &s,
            vec![&s.env, transfer(&s.env, &s.xlm, &other, &s.account, 1_000)]
        ),
        Ok(())
    );
}

#[test]
fn agents_are_held_to_the_guard_as_well() {
    let s = setup();
    let agent = keypair(9);
    s.client.add_agent(
        &public_key(&s.env, &agent),
        &vec![
            &s.env,
            AgentLimit {
                token: s.xlm.clone(),
                amount: 1_000,
            },
        ],
        &Vec::new(&s.env),
        &100,
        &2_000,
    );
    guard(&s);
    let to = Address::generate(&s.env);
    let payload = BytesN::random(&s.env);
    let signature: Val = AgentSignature {
        agent: key_hash(&s.env, &public_key(&s.env, &agent)),
        signature: raw_signature(&s.env, &agent, &payload, AGENT_CONTEXT),
    }
    .into_val(&s.env);
    assert_eq!(
        s.env.try_invoke_contract_check_auth::<AccountError>(
            &s.account,
            &payload,
            signature,
            &vec![&s.env, transfer(&s.env, &s.xlm, &s.account, &to, 500)],
        ),
        Err(Ok(AccountError::GuardLimitExceeded))
    );
}

#[test]
fn a_stricter_guard_applies_at_once_and_a_looser_one_waits() {
    let s = setup();
    guard(&s);
    let limit = |amount: i128| {
        vec![
            &s.env,
            AgentLimit {
                token: s.xlm.clone(),
                amount,
            },
        ]
    };

    // Stricter: lower allowance, longer delay, an extra token.
    assert!(s.client.set_guard(&limit(50), &(2 * DAY)));
    assert!(s.client.set_guard(
        &vec![
            &s.env,
            AgentLimit {
                token: s.xlm.clone(),
                amount: 50
            },
            AgentLimit {
                token: s.usdc.clone(),
                amount: 10
            }
        ],
        &(2 * DAY)
    ));

    // Looser: waits the current delay (two days), can be cancelled.
    assert!(!s.client.set_guard(&limit(1_000), &(2 * DAY)));
    let change = s.client.guard_change().unwrap();
    assert_eq!(change.ready_at, START + 2 * DAY);
    s.client.cancel_guard_change();
    assert_eq!(s.client.guard_change(), None);
    assert_eq!(
        s.client.try_finish_guard_change(),
        Err(Ok(AccountError::NoGuardChange))
    );

    // Turning it off waits too, and only applies once the delay is over.
    assert!(!s.client.set_guard(&Vec::new(&s.env), &0));
    later(&s, 2 * DAY - 1);
    assert_eq!(
        s.client.try_finish_guard_change(),
        Err(Ok(AccountError::NotReady))
    );
    later(&s, 1);
    s.client.finish_guard_change();
    assert_eq!(s.client.guard().limits.len(), 0);
}

#[test]
fn guard_settings_are_checked() {
    let s = setup();
    let limit = vec![
        &s.env,
        AgentLimit {
            token: s.xlm.clone(),
            amount: 100,
        },
    ];
    assert_eq!(
        s.client.try_set_guard(&limit, &59),
        Err(Ok(AccountError::InvalidGuard))
    );
    assert_eq!(
        s.client.try_set_guard(&limit, &(31 * DAY)),
        Err(Ok(AccountError::InvalidGuard))
    );
    let negative = vec![
        &s.env,
        AgentLimit {
            token: s.xlm.clone(),
            amount: -1,
        },
    ];
    assert_eq!(
        s.client.try_set_guard(&negative, &DAY),
        Err(Ok(AccountError::InvalidGuard))
    );
    let twice = vec![
        &s.env,
        AgentLimit {
            token: s.xlm.clone(),
            amount: 1,
        },
        AgentLimit {
            token: s.xlm.clone(),
            amount: 2,
        },
    ];
    assert_eq!(
        s.client.try_set_guard(&twice, &DAY),
        Err(Ok(AccountError::InvalidGuard))
    );
    assert_eq!(
        s.client.try_set_guard(&Vec::new(&s.env), &DAY),
        Err(Ok(AccountError::NoGuard))
    );
    // An allowance of zero makes every send wait.
    assert!(s.client.set_guard(
        &vec![
            &s.env,
            AgentLimit {
                token: s.xlm.clone(),
                amount: 0
            }
        ],
        &DAY
    ));
}

#[test]
fn a_scheduled_transfer_pays_out_after_the_delay() {
    let s = setup();
    let to = Address::generate(&s.env);
    assert_eq!(
        s.client.try_schedule_transfer(&s.xlm, &to, &500),
        Err(Ok(AccountError::NoGuard))
    );
    guard(&s);
    assert_eq!(
        s.client.try_schedule_transfer(&s.xlm, &to, &0),
        Err(Ok(AccountError::InvalidTransfer))
    );
    assert_eq!(
        s.client.try_schedule_transfer(&s.xlm, &s.account, &5),
        Err(Ok(AccountError::InvalidTransfer))
    );

    let id = s.client.schedule_transfer(&s.xlm, &to, &500);
    let list = s.client.scheduled();
    assert_eq!(list.len(), 1);
    assert_eq!(list.get_unchecked(0).ready_at, START + DAY);

    later(&s, DAY - 1);
    assert_eq!(
        s.client.try_execute_transfer(&id),
        Err(Ok(AccountError::NotReady))
    );
    later(&s, 1);
    // Anyone can finish it: no signature is needed now.
    s.env.set_auths(&[]);
    s.client.execute_transfer(&id);
    let token = TokenClient::new(&s.env, &s.xlm);
    assert_eq!(token.balance(&to), 500);
    assert_eq!(token.balance(&s.account), 9_500);
    assert_eq!(s.client.scheduled().len(), 0);
    assert_eq!(
        s.client.try_execute_transfer(&id),
        Err(Ok(AccountError::UnknownTransfer))
    );
}

#[test]
fn a_scheduled_transfer_can_be_cancelled() {
    let s = setup();
    guard(&s);
    let to = Address::generate(&s.env);
    let first = s.client.schedule_transfer(&s.xlm, &to, &500);
    let second = s.client.schedule_transfer(&s.usdc, &to, &7);
    assert_ne!(first, second);
    s.client.cancel_transfer(&first);
    let list = s.client.scheduled();
    assert_eq!(list.len(), 1);
    assert_eq!(list.get_unchecked(0).id, second);
    later(&s, DAY);
    assert_eq!(
        s.client.try_execute_transfer(&first),
        Err(Ok(AccountError::UnknownTransfer))
    );
    assert_eq!(
        s.client.try_cancel_transfer(&first),
        Err(Ok(AccountError::UnknownTransfer))
    );
}

#[test]
fn the_key_cannot_be_replaced_while_a_guard_is_on() {
    let s = setup();
    guard(&s);
    assert_eq!(
        s.client.try_rotate_key(&public_key(&s.env, &keypair(5))),
        Err(Ok(AccountError::TurnOffGuardFirst))
    );
}

struct R {
    s: S,
    guardians: [Address; 3],
    new_key: BytesN<PUBLIC_KEY_LEN>,
}

/// Three guardians, two of whom must agree; recovery waits an hour.
fn recovery_setup() -> R {
    let s = setup();
    let guardians = [
        Address::generate(&s.env),
        Address::generate(&s.env),
        Address::generate(&s.env),
    ];
    s.client.set_guardians(
        &vec![
            &s.env,
            guardians[0].clone(),
            guardians[1].clone(),
            guardians[2].clone(),
        ],
        &2,
        &3_600,
    );
    let new_key = public_key(&s.env, &keypair(7));
    R {
        s,
        guardians,
        new_key,
    }
}

#[test]
fn guardians_hand_the_vault_to_a_new_key() {
    let r = recovery_setup();
    let s = &r.s;
    let hash = key_hash(&s.env, &r.new_key);

    // Things the old key set up, which recovery clears.
    guard(s);
    let to = Address::generate(&s.env);
    s.client.schedule_transfer(&s.xlm, &to, &500);
    s.client
        .set_backup(&Bytes::from_slice(&s.env, b"old phrase, encrypted"));

    s.client.approve_recovery(&r.guardians[0], &hash);
    assert_eq!(s.client.recovery(), None);
    assert_eq!(
        s.client.try_finish_recovery(&r.new_key),
        Err(Ok(AccountError::NoRecovery))
    );
    s.client.approve_recovery(&r.guardians[2], &hash);
    let pending = s.client.recovery().unwrap();
    // Two guardians agreed: their own hour counts, not the guard's day.
    assert_eq!(pending.ready_at, START + 3_600);

    later(s, 3_600 - 1);
    assert_eq!(
        s.client.try_finish_recovery(&r.new_key),
        Err(Ok(AccountError::NotReady))
    );
    later(s, 1);
    assert_eq!(
        s.client
            .try_finish_recovery(&public_key(&s.env, &keypair(8))),
        Err(Ok(AccountError::WrongRecoveryKey))
    );
    s.env.set_auths(&[]);
    s.client.finish_recovery(&r.new_key);

    assert_eq!(s.client.public_key(), r.new_key);
    let (account, old, new): (Address, BytesN<32>, BytesN<32>) =
        s.env.as_contract(&s.factory, || {
            s.env.storage().instance().get(&0u32).unwrap()
        });
    assert_eq!(account, s.account);
    assert_eq!(old, key_hash(&s.env, &public_key(&s.env, &s.owner)));
    assert_eq!(new, hash);
    assert_eq!(s.client.scheduled().len(), 0);
    assert_eq!(s.client.backup(), None);
    assert_eq!(s.client.recovery(), None);
    assert_eq!(s.client.recovery_votes().len(), 0);
    // The guard stays, protecting the new owner too.
    assert_eq!(s.client.guard().limits.len(), 1);
}

#[test]
fn without_a_guard_recovery_waits_the_guardians_delay() {
    let r = recovery_setup();
    let s = &r.s;
    let hash = key_hash(&s.env, &r.new_key);
    s.client.approve_recovery(&r.guardians[0], &hash);
    s.client.approve_recovery(&r.guardians[1], &hash);
    assert_eq!(s.client.recovery().unwrap().ready_at, START + 3_600);
    later(s, 3_600);
    s.client.finish_recovery(&r.new_key);
    assert_eq!(s.client.public_key(), r.new_key);
}

/// Names `n` as the only guardian: a lost key is covered, a stolen one is not.
fn one_guardian(s: &S) -> Address {
    let g = Address::generate(&s.env);
    assert!(s
        .client
        .set_guardians(&vec![&s.env, g.clone()], &1, &3_600));
    g
}

#[test]
fn the_owner_can_stop_a_recovery_one_guardian_started() {
    let s = &setup();
    let g = one_guardian(s);
    guard(s);
    let new_key = public_key(&s.env, &keypair(7));
    let hash = key_hash(&s.env, &new_key);
    s.client.approve_recovery(&g, &hash);
    // Never quicker than the guard's day, so the owner has time to notice.
    assert_eq!(s.client.recovery().unwrap().ready_at, START + DAY);
    // The vault stays usable meanwhile.
    let to = Address::generate(&s.env);
    assert_eq!(
        owner_check(s, vec![&s.env, transfer(&s.env, &s.xlm, &s.account, &to, 10)]),
        Ok(())
    );
    s.client.cancel_recovery();
    assert_eq!(s.client.recovery(), None);
    later(s, DAY);
    assert_eq!(
        s.client.try_finish_recovery(&new_key),
        Err(Ok(AccountError::NoRecovery))
    );
}

#[test]
fn a_stolen_key_cannot_undo_what_two_guardians_agreed_on() {
    let r = recovery_setup();
    let s = &r.s;
    guard(s);
    let hash = key_hash(&s.env, &r.new_key);
    let thief = Address::generate(&s.env);

    // The thief schedules everything and asks to drop the guardians and the guard.
    let id = s.client.schedule_transfer(&s.xlm, &thief, &9_000);
    assert!(!s.client.set_guardians(&Vec::new(&s.env), &0, &0));
    assert!(!s.client.set_guard(&Vec::new(&s.env), &0));
    let plan = s.client.add_recurring(&s.xlm, &thief, &50, &60, &0, &0);
    // Raising the guard's delay must not stretch the recovery.
    assert!(!s.client.set_guard(
        &vec![
            &s.env,
            AgentLimit {
                token: s.xlm.clone(),
                amount: 200
            }
        ],
        &MAX_DELAY
    ));

    // The guardians agree within the day; from now on the vault is locked.
    later(s, DAY - 100);
    s.client.approve_recovery(&r.guardians[0], &hash);
    assert_eq!(owner_check(s, Vec::new(&s.env)), Ok(()));
    // Nor can the thief keep wiping the first approval before the second comes.
    assert_eq!(
        s.client.try_cancel_recovery(),
        Err(Ok(AccountError::OnlyGuardiansCancel))
    );
    assert_eq!(s.client.recovery_votes().len(), 1);
    s.client.approve_recovery(&r.guardians[1], &hash);
    let locked = AccountError::RecoveryUnderWay;
    assert_eq!(owner_check(s, Vec::new(&s.env)), Err(Ok(locked)));
    assert_eq!(
        owner_check(s, vec![&s.env, transfer(&s.env, &s.xlm, &s.account, &thief, 1)]),
        Err(Ok(locked))
    );
    assert_eq!(s.client.try_cancel_recovery(), Err(Ok(locked)));
    assert_eq!(
        s.client.try_set_guardians(&Vec::new(&s.env), &0, &0),
        Err(Ok(locked))
    );

    // Everything the thief had waiting comes due, and none of it runs.
    later(s, 3_600);
    assert_eq!(s.client.try_execute_transfer(&id), Err(Ok(locked)));
    assert_eq!(s.client.try_pay_recurring(&plan), Err(Ok(locked)));
    assert_eq!(s.client.try_finish_guard_change(), Err(Ok(locked)));
    assert_eq!(s.client.try_finish_guardians_change(), Err(Ok(locked)));

    s.client.finish_recovery(&r.new_key);
    assert_eq!(s.client.public_key(), r.new_key);
    assert_eq!(s.client.guardians_change(), None);
    assert_eq!(s.client.guard_change(), None);
    assert_eq!(s.client.scheduled().len(), 0);
    assert_eq!(s.client.guardians().unwrap().guardians.len(), 3);
    assert_eq!(TokenClient::new(&s.env, &s.xlm).balance(&thief), 0);
    // The old key opens nothing any more.
    assert!(owner_check(s, Vec::new(&s.env)).is_err());
}

#[test]
fn a_recovery_locks_agents_too() {
    let r = recovery_setup();
    let s = &r.s;
    let agent = keypair(9);
    let id = s.client.add_agent(
        &public_key(&s.env, &agent),
        &vec![
            &s.env,
            AgentLimit {
                token: s.xlm.clone(),
                amount: 100
            }
        ],
        &Vec::new(&s.env),
        &1_000,
        &50_000,
    );
    let to = Address::generate(&s.env);
    let check = || {
        let payload = BytesN::random(&s.env);
        let signature: Val = AgentSignature {
            agent: id.clone(),
            signature: raw_signature(&s.env, &agent, &payload, AGENT_CONTEXT),
        }
        .into_val(&s.env);
        s.env.try_invoke_contract_check_auth::<AccountError>(
            &s.account,
            &payload,
            signature,
            &vec![&s.env, transfer(&s.env, &s.xlm, &s.account, &to, 1)],
        )
    };
    assert_eq!(check(), Ok(()));
    let hash = key_hash(&s.env, &r.new_key);
    s.client.approve_recovery(&r.guardians[0], &hash);
    s.client.approve_recovery(&r.guardians[1], &hash);
    assert_eq!(check(), Err(Ok(AccountError::RecoveryUnderWay)));
}

#[test]
fn guardians_can_call_a_recovery_off() {
    let r = recovery_setup();
    let s = &r.s;
    let hash = key_hash(&s.env, &r.new_key);
    s.client.approve_recovery(&r.guardians[0], &hash);
    s.client.approve_recovery(&r.guardians[1], &hash);
    assert!(owner_check(s, Vec::new(&s.env)).is_err());
    // Only someone who approved can take it back, and only with their own signature.
    assert_eq!(
        s.client.try_withdraw_approval(&r.guardians[2]),
        Err(Ok(AccountError::NotAGuardian))
    );
    s.env.set_auths(&[]);
    assert!(s.client.try_withdraw_approval(&r.guardians[1]).is_err());
    s.env.mock_all_auths();
    s.client.withdraw_approval(&r.guardians[1]);
    assert_eq!(s.client.recovery(), None);
    assert_eq!(owner_check(s, Vec::new(&s.env)), Ok(()));
    // Approved again, the wait starts over.
    later(s, 1_000);
    s.client.approve_recovery(&r.guardians[1], &hash);
    assert_eq!(s.client.recovery().unwrap().ready_at, START + 1_000 + 3_600);
}

#[test]
fn a_changed_mind_restarts_the_wait() {
    let r = recovery_setup();
    let s = &r.s;
    let hash = key_hash(&s.env, &r.new_key);
    let other = key_hash(&s.env, &public_key(&s.env, &keypair(8)));
    s.client.approve_recovery(&r.guardians[0], &hash);
    s.client.approve_recovery(&r.guardians[1], &hash);
    // One of them backs another key: the first recovery is off, not paused.
    s.client.approve_recovery(&r.guardians[1], &other);
    assert_eq!(s.client.recovery(), None);
    later(s, 3_600);
    s.client.approve_recovery(&r.guardians[1], &hash);
    assert_eq!(s.client.recovery().unwrap().ready_at, START + 7_200);
    assert_eq!(
        s.client.try_finish_recovery(&r.new_key),
        Err(Ok(AccountError::NotReady))
    );
}

#[test]
fn changing_guardians_waits() {
    let r = recovery_setup();
    let s = &r.s;
    let other = vec![&s.env, Address::generate(&s.env)];
    // Without a guard: the guardians' own delay. With one: the longer of the two.
    assert!(!s.client.set_guardians(&other, &1, &60));
    assert_eq!(s.client.guardians_change().unwrap().ready_at, START + 3_600);
    guard(s);
    assert!(!s.client.set_guardians(&other, &1, &60));
    assert_eq!(s.client.guardians_change().unwrap().ready_at, START + DAY);
    assert_eq!(s.client.guardians().unwrap().guardians.len(), 3);
    later(s, DAY - 1);
    assert_eq!(
        s.client.try_finish_guardians_change(),
        Err(Ok(AccountError::NotReady))
    );
    s.client.cancel_guardians_change();
    later(s, 1);
    assert_eq!(
        s.client.try_finish_guardians_change(),
        Err(Ok(AccountError::NoGuardiansChange))
    );
    assert_eq!(
        s.client.try_cancel_guardians_change(),
        Err(Ok(AccountError::NoGuardiansChange))
    );

    // Left alone it applies, without a signature, and drops old approvals.
    s.client.set_guardians(&other, &1, &60);
    s.client
        .approve_recovery(&r.guardians[0], &key_hash(&s.env, &r.new_key));
    later(s, DAY);
    s.env.set_auths(&[]);
    s.client.finish_guardians_change();
    assert_eq!(s.client.guardians().unwrap().guardians, other);
    assert_eq!(s.client.recovery_votes().len(), 0);
    assert_eq!(s.client.guardians_change(), None);
}

#[test]
fn a_thief_cannot_name_their_own_guardians_at_once_while_a_guard_is_on() {
    let s = &setup();
    guard(s);
    let own = vec![&s.env, Address::generate(&s.env), Address::generate(&s.env)];
    assert!(!s.client.set_guardians(&own, &2, &60));
    assert_eq!(s.client.guardians(), None);
    assert_eq!(s.client.guardians_change().unwrap().ready_at, START + DAY);
    assert_eq!(
        s.client
            .try_approve_recovery(&own.get_unchecked(0), &key_hash(&s.env, &public_key(&s.env, &keypair(7)))),
        Err(Ok(AccountError::NotAGuardian))
    );
}

#[test]
fn a_recovery_needs_enough_guardians_until_the_end() {
    let r = recovery_setup();
    let s = &r.s;
    let hash = key_hash(&s.env, &r.new_key);
    s.client.approve_recovery(&r.guardians[0], &hash);
    s.client.approve_recovery(&r.guardians[1], &hash);
    // One of them changes their mind and backs another key.
    let other = key_hash(&s.env, &public_key(&s.env, &keypair(8)));
    s.client.approve_recovery(&r.guardians[1], &other);
    later(s, 3_600);
    assert_eq!(
        s.client.try_finish_recovery(&r.new_key),
        Err(Ok(AccountError::NoRecovery))
    );
}

#[test]
fn only_guardians_can_approve() {
    let r = recovery_setup();
    let s = &r.s;
    let hash = key_hash(&s.env, &r.new_key);
    let stranger = Address::generate(&s.env);
    assert_eq!(
        s.client.try_approve_recovery(&stranger, &hash),
        Err(Ok(AccountError::NotAGuardian))
    );
    let current = key_hash(&s.env, &public_key(&s.env, &s.owner));
    assert_eq!(
        s.client.try_approve_recovery(&r.guardians[0], &current),
        Err(Ok(AccountError::SameKey))
    );
}

#[test]
fn approving_needs_the_guardians_own_signature() {
    let r = recovery_setup();
    let s = &r.s;
    s.env.set_auths(&[]);
    assert!(s
        .client
        .try_approve_recovery(&r.guardians[0], &key_hash(&s.env, &r.new_key))
        .is_err());
}

#[test]
fn guardian_settings_are_checked() {
    let s = setup();
    let a = Address::generate(&s.env);
    let b = Address::generate(&s.env);
    let invalid = Err(Ok(AccountError::InvalidGuardians));
    assert_eq!(
        s.client
            .try_set_guardians(&vec![&s.env, a.clone()], &2, &3_600),
        invalid
    );
    assert_eq!(
        s.client
            .try_set_guardians(&vec![&s.env, a.clone()], &0, &3_600),
        invalid
    );
    assert_eq!(
        s.client
            .try_set_guardians(&vec![&s.env, a.clone(), a.clone()], &1, &3_600),
        invalid
    );
    assert_eq!(
        s.client
            .try_set_guardians(&vec![&s.env, s.account.clone()], &1, &3_600),
        invalid
    );
    assert_eq!(
        s.client
            .try_set_guardians(&vec![&s.env, a.clone()], &1, &10),
        invalid
    );
    let six = vec![
        &s.env,
        a.clone(),
        b.clone(),
        Address::generate(&s.env),
        Address::generate(&s.env),
        Address::generate(&s.env),
        Address::generate(&s.env),
    ];
    assert_eq!(s.client.try_set_guardians(&six, &1, &3_600), invalid);

    s.client
        .set_guardians(&vec![&s.env, a.clone(), b], &1, &3_600);
    assert_eq!(s.client.guardians().unwrap().threshold, 1);
    // An empty list turns recovery off, after the wait.
    s.client.set_guardians(&Vec::new(&s.env), &0, &0);
    later(&s, 3_600);
    s.client.finish_guardians_change();
    assert_eq!(s.client.guardians(), None);
    assert_eq!(
        s.client.try_approve_recovery(&a, &BytesN::random(&s.env)),
        Err(Ok(AccountError::NotAGuardian))
    );
}

#[test]
fn the_passkey_backup_is_kept_until_the_key_changes() {
    let s = setup();
    assert_eq!(s.client.backup(), None);
    let data = Bytes::from_slice(&s.env, &[7u8; 61]);
    s.client.set_backup(&data);
    assert_eq!(s.client.backup(), Some(data));
    assert_eq!(
        s.client
            .try_set_backup(&Bytes::from_slice(&s.env, &[0u8; 257])),
        Err(Ok(AccountError::BackupTooLarge))
    );
    s.client.rotate_key(&public_key(&s.env, &keypair(3)));
    assert_eq!(s.client.backup(), None);
    s.client.set_backup(&Bytes::from_slice(&s.env, &[1u8; 10]));
    s.client.set_backup(&Bytes::new(&s.env));
    assert_eq!(s.client.backup(), None);
}

#[test]
fn security_changes_need_the_owner() {
    let s = setup();
    s.env.set_auths(&[]);
    let limit = vec![
        &s.env,
        AgentLimit {
            token: s.xlm.clone(),
            amount: 100,
        },
    ];
    assert!(s.client.try_set_guard(&limit, &DAY).is_err());
    assert!(s
        .client
        .try_set_guardians(&vec![&s.env, Address::generate(&s.env)], &1, &3_600)
        .is_err());
    assert!(s
        .client
        .try_set_backup(&Bytes::from_slice(&s.env, b"x"))
        .is_err());
    assert!(s.client.try_cancel_recovery().is_err());
    assert!(s.client.try_upgrade(&BytesN::random(&s.env)).is_err());
}

mod account_code {
    soroban_sdk::contractimport!(file = "../target/wasm32v1-none/release/pq_account.wasm");
}

#[test]
fn the_vault_updates_only_to_code_its_factory_offers() {
    let s = setup();
    guard(&s);
    let wasm = s.env.deployer().upload_contract_wasm(account_code::WASM);
    let factory = MockFactoryClient::new(&s.env, &s.factory);

    // The owner signed for one version; the factory offers another.
    factory.set_wasm(&BytesN::random(&s.env));
    assert_eq!(
        s.client.try_upgrade(&wasm),
        Err(Ok(AccountError::CodeNotOffered))
    );

    factory.set_wasm(&wasm);
    s.client.upgrade(&wasm);
    // Same storage, new code.
    let updated = account_code::Client::new(&s.env, &s.account);
    assert_eq!(updated.public_key(), public_key(&s.env, &s.owner));
    assert_eq!(updated.guard().limits.len(), 1);
}

#[test]
fn setting_the_guard_again_does_not_reset_what_already_left() {
    let s = setup();
    guard(&s);
    let to = Address::generate(&s.env);
    let send = |token: &Address, amount: i128| {
        owner_check(&s, vec![&s.env, transfer(&s.env, token, &s.account, &to, amount)])
    };
    let limit = |token: &Address, amount: i128| AgentLimit { token: token.clone(), amount };
    let over = Err(Ok(AccountError::GuardLimitExceeded));
    assert_eq!(send(&s.xlm, 100), Ok(()));

    // The same guard once more hands out nothing new.
    guard(&s);
    assert_eq!(s.client.guard().spent, vec![&s.env, 100]);
    assert_eq!(send(&s.xlm, 1), over);

    // Nor does a stricter one that lists its tokens in another order.
    let both = vec![&s.env, limit(&s.usdc, 50), limit(&s.xlm, 90)];
    assert!(s.client.set_guard(&both, &DAY));
    assert_eq!(s.client.guard().spent, vec![&s.env, 0, 100]);
    assert_eq!(send(&s.xlm, 1), over);
    assert_eq!(send(&s.usdc, 50), Ok(()));
    let swapped = vec![&s.env, limit(&s.xlm, 90), limit(&s.usdc, 50)];
    assert!(s.client.set_guard(&swapped, &DAY));
    assert_eq!(s.client.guard().spent, vec![&s.env, 100, 50]);
    assert_eq!(send(&s.usdc, 1), over);

    // The 24 hours still run from the first send.
    later(&s, GUARD_PERIOD);
    assert_eq!(s.client.guard().spent, vec![&s.env, 0, 0]);
    assert_eq!(send(&s.xlm, 90), Ok(()));

    // A looser guard, once it applies, adds only the difference.
    let looser = vec![&s.env, limit(&s.xlm, 120), limit(&s.usdc, 50)];
    s.client.set_guard(&looser, &DAY);
    later(&s, DAY);
    assert_eq!(send(&s.xlm, 90), Ok(()));
    s.client.finish_guard_change();
    assert_eq!(send(&s.xlm, 31), over);
    assert_eq!(send(&s.xlm, 30), Ok(()));
}
