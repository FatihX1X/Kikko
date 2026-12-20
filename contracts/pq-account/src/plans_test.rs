extern crate std;

use soroban_sdk::{
    contract, contracterror, contractimpl,
    testutils::{Address as _, Events as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    vec, Address, BytesN, Env,
};

use crate::{AccountError, AgentLimit, PqAccount, PqAccountArgs, PqAccountClient, PUBLIC_KEY_LEN};

const START: u64 = 1_800_000_000;
const DAY: u64 = 24 * 60 * 60;

#[contract]
struct MockFactory;

#[contractimpl]
impl MockFactory {
    pub fn reindex(_env: Env, account: Address, _old: BytesN<32>, _new: BytesN<32>) {
        account.require_auth();
    }
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum PoolError {
    PriceMoved = 403,
}

/// A pool that pays `rate` of token B per token A, read from its storage.
#[contract]
struct MockPool;

#[contractimpl]
impl MockPool {
    pub fn setup(env: Env, a: Address, b: Address, rate: i128) {
        env.storage().instance().set(&0u32, &(a, b, rate));
    }

    pub fn swap(env: Env, account: Address, token_in: Address, amount_in: i128, min_out: i128) -> Result<i128, PoolError> {
        account.require_auth();
        let (a, b, rate): (Address, Address, i128) = env.storage().instance().get(&0u32).unwrap();
        assert_eq!(token_in, a);
        let out = amount_in * rate;
        if out < min_out {
            return Err(PoolError::PriceMoved);
        }
        let pool = env.current_contract_address();
        TokenClient::new(&env, &a).transfer(&account, &pool, &amount_in);
        TokenClient::new(&env, &b).transfer(&pool, &account, &out);
        Ok(out)
    }
}

struct S {
    env: Env,
    account: Address,
    client: PqAccountClient<'static>,
    xlm: Address,
    usdc: Address,
    pool: Address,
}

fn setup() -> S {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(START);
    let factory = env.register(MockFactory, ());
    let key = BytesN::<PUBLIC_KEY_LEN>::from_array(&env, &[7; PUBLIC_KEY_LEN]);
    let account = env.register(PqAccount, PqAccountArgs::__constructor(&factory, &key));
    let client = PqAccountClient::new(&env, &account);
    let admin = Address::generate(&env);
    let xlm = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let usdc = env.register_stellar_asset_contract_v2(admin).address();
    StellarAssetClient::new(&env, &xlm).mint(&account, &10_000);
    let pool = env.register(MockPool, ());
    MockPoolClient::new(&env, &pool).setup(&xlm, &usdc, &2);
    StellarAssetClient::new(&env, &usdc).mint(&pool, &1_000_000);
    S { env, account, client, xlm, usdc, pool }
}

fn later(s: &S, seconds: u64) {
    let t = s.env.ledger().timestamp();
    s.env.ledger().set_timestamp(t + seconds);
}

fn balance(s: &S, token: &Address, who: &Address) -> i128 {
    TokenClient::new(&s.env, token).balance(who)
}

/// From here on nothing is approved for free: every `require_auth` must be met for real.
fn stop_mocking(s: &S) {
    s.env.set_auths(&[]);
}

#[test]
fn a_repeating_payment_pays_each_interval_and_stops_after_its_count() {
    let s = setup();
    let to = Address::generate(&s.env);
    let id = s.client.add_recurring(&s.xlm, &to, &100, &DAY, &(START + DAY), &3);
    assert_eq!(s.client.recurring().len(), 1);
    stop_mocking(&s);

    // Not before it is due, and needing no signature once it is.
    assert_eq!(s.client.try_pay_recurring(&id), Err(Ok(AccountError::NotReady)));
    later(&s, DAY);
    s.client.pay_recurring(&id);
    assert_eq!(balance(&s, &s.xlm, &to), 100);
    assert_eq!(s.client.try_pay_recurring(&id), Err(Ok(AccountError::NotReady)));
    assert_eq!(s.client.recurring().get_unchecked(0).remaining, 2);

    // A missed payment can be caught up.
    later(&s, 2 * DAY);
    s.client.pay_recurring(&id);
    s.client.pay_recurring(&id);
    assert_eq!(balance(&s, &s.xlm, &to), 300);
    // The third payment was the last.
    assert_eq!(s.client.recurring().len(), 0);
    assert_eq!(s.client.try_pay_recurring(&id), Err(Ok(AccountError::UnknownRecurring)));
}

#[test]
fn a_repeating_payment_without_a_count_runs_until_cancelled() {
    let s = setup();
    let to = Address::generate(&s.env);
    let id = s.client.add_recurring(&s.xlm, &to, &10, &60, &0, &0);
    // A start in the past means now.
    assert_eq!(s.client.recurring().get_unchecked(0).next_at, START);
    for _ in 0..5 {
        s.client.pay_recurring(&id);
        later(&s, 60);
    }
    assert_eq!(balance(&s, &s.xlm, &to), 50);
    s.client.cancel_recurring(&id);
    assert_eq!(s.client.try_pay_recurring(&id), Err(Ok(AccountError::UnknownRecurring)));
}

#[test]
fn repeating_payments_are_checked_and_need_the_owner() {
    let s = setup();
    let to = Address::generate(&s.env);
    let bad = |amount: i128, to: &Address, interval: u64| s.client.try_add_recurring(&s.xlm, to, &amount, &interval, &0, &0);
    assert_eq!(bad(0, &to, DAY), Err(Ok(AccountError::InvalidRecurring)));
    assert_eq!(bad(10, &s.account, DAY), Err(Ok(AccountError::InvalidRecurring)));
    assert_eq!(bad(10, &to, 59), Err(Ok(AccountError::InvalidRecurring)));
    assert_eq!(bad(10, &to, 367 * DAY), Err(Ok(AccountError::InvalidRecurring)));
    for _ in 0..crate::MAX_RECURRING {
        s.client.add_recurring(&s.xlm, &to, &1, &DAY, &0, &0);
    }
    assert_eq!(bad(10, &to, DAY), Err(Ok(AccountError::TooManyRecurring)));

    let id = s.client.recurring().get_unchecked(0).id;
    stop_mocking(&s);
    assert!(s.client.try_add_recurring(&s.xlm, &to, &1, &DAY, &0, &0).is_err());
    assert!(s.client.try_cancel_recurring(&id).is_err());
}

#[test]
fn repeating_payments_count_against_the_daily_allowance() {
    let s = setup();
    s.client.set_guard(&vec![&s.env, AgentLimit { token: s.xlm.clone(), amount: 150 }], &DAY);
    let to = Address::generate(&s.env);
    let id = s.client.add_recurring(&s.xlm, &to, &100, &60, &0, &0);
    s.client.pay_recurring(&id);
    later(&s, 60);
    assert_eq!(s.client.try_pay_recurring(&id), Err(Ok(AccountError::GuardLimitExceeded)));
    assert_eq!(balance(&s, &s.xlm, &to), 100);
    // A new 24 hours lets it through again.
    later(&s, DAY);
    s.client.pay_recurring(&id);
    assert_eq!(balance(&s, &s.xlm, &to), 200);
}

#[test]
fn a_limit_order_fills_only_at_its_price_without_a_signature() {
    let s = setup();
    // 1,000 XLM for at least 2,500 USDC: the pool pays only 2,000 now.
    let id = s.client.place_order(&s.pool, &s.xlm, &1_000, &2_500, &(START + DAY));
    assert_eq!(s.client.orders().len(), 1);
    stop_mocking(&s);

    assert!(s.client.try_fill_order(&id).is_err());
    assert_eq!(s.client.orders().len(), 1);
    assert_eq!(balance(&s, &s.xlm, &s.account), 10_000);

    // The price gets better: the order fills, approved by the vault itself.
    MockPoolClient::new(&s.env, &s.pool).setup(&s.xlm, &s.usdc, &3);
    assert_eq!(s.client.fill_order(&id), 3_000);
    let filled = s
        .env
        .events()
        .all()
        .filter_by_contract(&s.account)
        .events()
        .iter()
        .any(|e| std::format!("{:?}", e).contains("order_filled"));
    assert!(filled);
    assert_eq!(balance(&s, &s.xlm, &s.account), 9_000);
    assert_eq!(balance(&s, &s.usdc, &s.account), 3_000);
    assert_eq!(s.client.orders().len(), 0);
    assert_eq!(s.client.try_fill_order(&id), Err(Ok(AccountError::UnknownOrder)));
}

#[test]
fn an_order_past_its_time_closes_instead_of_filling() {
    let s = setup();
    let id = s.client.place_order(&s.pool, &s.xlm, &1_000, &1_000, &(START + 60));
    later(&s, 61);
    assert_eq!(s.client.fill_order(&id), 0);
    assert_eq!(s.client.orders().len(), 0);
    assert_eq!(balance(&s, &s.xlm, &s.account), 10_000);
}

#[test]
fn orders_are_checked_cancelled_by_the_owner_and_held_to_the_allowance() {
    let s = setup();
    let bad = |amount: i128, min: i128, expires: u64| s.client.try_place_order(&s.pool, &s.xlm, &amount, &min, &expires);
    assert_eq!(bad(0, 1, START + 60), Err(Ok(AccountError::InvalidOrder)));
    assert_eq!(bad(1, 0, START + 60), Err(Ok(AccountError::InvalidOrder)));
    assert_eq!(bad(1, 1, START), Err(Ok(AccountError::InvalidOrder)));
    assert_eq!(bad(1, 1, START + 367 * DAY), Err(Ok(AccountError::InvalidOrder)));
    assert_eq!(
        s.client.try_place_order(&s.account, &s.xlm, &1, &1, &(START + 60)),
        Err(Ok(AccountError::InvalidOrder))
    );

    let id = s.client.place_order(&s.pool, &s.xlm, &500, &1, &(START + DAY));
    s.client.cancel_order(&id);
    assert_eq!(s.client.try_fill_order(&id), Err(Ok(AccountError::UnknownOrder)));

    s.client.set_guard(&vec![&s.env, AgentLimit { token: s.xlm.clone(), amount: 400 }], &DAY);
    let id = s.client.place_order(&s.pool, &s.xlm, &500, &1, &(START + DAY));
    assert_eq!(s.client.try_fill_order(&id), Err(Ok(AccountError::GuardLimitExceeded)));
    // Refused orders stay open.
    assert_eq!(s.client.orders().len(), 1);

    stop_mocking(&s);
    assert!(s.client.try_cancel_order(&id).is_err());
    assert!(s.client.try_place_order(&s.pool, &s.xlm, &1, &1, &(START + 60)).is_err());
}

#[test]
fn recovery_clears_repeating_payments_and_orders() {
    let s = setup();
    let to = Address::generate(&s.env);
    s.client.add_recurring(&s.xlm, &to, &1, &DAY, &0, &0);
    s.client.place_order(&s.pool, &s.xlm, &1, &1, &(START + DAY));

    let guardian = Address::generate(&s.env);
    s.client.set_guardians(&vec![&s.env, guardian.clone()], &1, &60);
    let new_key = BytesN::<PUBLIC_KEY_LEN>::from_array(&s.env, &[9; PUBLIC_KEY_LEN]);
    s.client.approve_recovery(&guardian, &crate::key_hash(&s.env, &new_key));
    later(&s, 60);
    s.client.finish_recovery(&new_key);
    assert_eq!(s.client.recurring().len(), 0);
    assert_eq!(s.client.orders().len(), 0);
}

/// Adds an agent allowed `limit` XLM per 100 ledgers until ledger `expires`,
/// and makes the next plan count as set up by it (as `__check_auth` does when
/// the agent signs it). Returns the agent id.
fn agent_signs_next_plan(s: &S, limit: i128, expires: u32) -> BytesN<32> {
    let key = BytesN::<PUBLIC_KEY_LEN>::from_array(&s.env, &[9; PUBLIC_KEY_LEN]);
    let id = s
        .client
        .add_agent(&key, &vec![&s.env, AgentLimit { token: s.xlm.clone(), amount: limit }], &vec![&s.env], &100, &expires);
    s.env.as_contract(&s.account, || s.env.storage().instance().set(&crate::DataKey::AuthAgent, &id));
    id
}

fn set_ledger(s: &S, seq: u32) {
    s.env.ledger().set_sequence_number(seq);
}

#[test]
fn an_agents_repeating_payment_is_charged_to_the_agent_each_time() {
    let s = setup();
    set_ledger(&s, 1_000);
    let agent = agent_signs_next_plan(&s, 150, 5_000);
    let to = Address::generate(&s.env);
    let id = s.client.add_recurring(&s.xlm, &to, &100, &60, &START, &0);

    s.client.pay_recurring(&id);
    assert_eq!(s.client.agent(&agent).unwrap().spent, vec![&s.env, 100i128]);
    // A second payment the same period would go over the agent's limit.
    later(&s, 60);
    assert_eq!(s.client.try_pay_recurring(&id), Err(Ok(AccountError::AgentLimitExceeded)));
    // Next period it goes through.
    set_ledger(&s, 1_100);
    s.client.pay_recurring(&id);
    assert_eq!(balance(&s, &s.xlm, &to), 200);

    // Once the agent is revoked, its plans go with it.
    s.client.revoke_agent(&agent);
    assert_eq!(s.client.recurring().len(), 0);
}

#[test]
fn an_agents_plans_end_when_it_expires() {
    let s = setup();
    set_ledger(&s, 1_000);
    agent_signs_next_plan(&s, 1_000, 1_050);
    let to = Address::generate(&s.env);
    let id = s.client.add_recurring(&s.xlm, &to, &100, &60, &START, &0);
    let order = s.client.place_order(&s.pool, &s.xlm, &100, &1, &(START + DAY));
    set_ledger(&s, 1_051);
    s.client.pay_recurring(&id);
    assert_eq!(balance(&s, &s.xlm, &to), 0);
    assert_eq!(s.client.recurring().len(), 0);
    assert_eq!(s.client.fill_order(&order), 0);
    assert_eq!(s.client.orders().len(), 0);
    assert_eq!(balance(&s, &s.xlm, &s.account), 10_000);
}

#[test]
fn an_agents_order_is_charged_to_the_agent_and_owner_plans_are_not() {
    let s = setup();
    set_ledger(&s, 1_000);
    let agent = agent_signs_next_plan(&s, 100, 5_000);
    let first = s.client.place_order(&s.pool, &s.xlm, &100, &1, &(START + DAY));
    assert_eq!(s.client.fill_order(&first), 200);
    assert_eq!(s.client.agent(&agent).unwrap().spent, vec![&s.env, 100i128]);
    let second = s.client.place_order(&s.pool, &s.xlm, &50, &1, &(START + DAY));
    assert_eq!(s.client.try_fill_order(&second), Err(Ok(AccountError::AgentLimitExceeded)));
    assert_eq!(s.client.orders().len(), 1);

    // Once the owner signs, plans are the owner's and the agent's limit is not touched.
    s.env.as_contract(&s.account, || s.env.storage().instance().remove(&crate::DataKey::AuthAgent));
    let to = Address::generate(&s.env);
    let id = s.client.add_recurring(&s.xlm, &to, &500, &60, &START, &0);
    s.client.pay_recurring(&id);
    assert_eq!(balance(&s, &s.xlm, &to), 500);
    assert_eq!(s.client.agent(&agent).unwrap().spent, vec![&s.env, 100i128]);
    // Revoking the agent leaves the owner's plan alone.
    s.client.revoke_agent(&agent);
    assert_eq!(s.client.recurring().len(), 1);
    assert_eq!(s.client.orders().len(), 0);
}
