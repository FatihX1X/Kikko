extern crate std;

use super::*;
use soroban_sdk::testutils::{Address as _, AuthorizedFunction, AuthorizedInvocation, Ledger};
use soroban_sdk::{contract, contractimpl, symbol_short, token::StellarAssetClient, IntoVal, Symbol};

/// A price feed whose prices the test sets.
#[contract]
pub struct MockFeed;

#[contractimpl]
impl MockFeed {
    pub fn set(env: Env, id: BytesN<32>, price: i128, timestamp: u64) {
        env.storage().instance().set(&id, &(price, timestamp));
    }

    pub fn latest_round(env: Env, data_id: BytesN<32>, decimals: u32) -> Round {
        assert_eq!(decimals, 18);
        let (price, timestamp): (i128, u64) = env.storage().instance().get(&data_id).unwrap();
        Round { round_id: 1, answer: I256::from_i128(&env, price), timestamp }
    }
}

const NOW: u64 = 1_800_000_000;
/// 1 XLM = 0.12 USD, 1 USDC = 1 USD (times 10^18).
const XLM_USD: i128 = 120_000_000_000_000_000;
const USDC_USD: i128 = 1_000_000_000_000_000_000;
const UNIT: i128 = 10_000_000;

struct Setup<'a> {
    env: Env,
    pool: PqSwapClient<'a>,
    feed: MockFeedClient<'a>,
    xlm: Address,
    usdc: Address,
    id_xlm: BytesN<32>,
    id_usdc: BytesN<32>,
}

fn setup<'a>() -> Setup<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| l.timestamp = NOW);
    let issuer = Address::generate(&env);
    let xlm = env.register_stellar_asset_contract_v2(issuer.clone()).address();
    let usdc = env.register_stellar_asset_contract_v2(issuer).address();
    let feed_id = env.register(MockFeed, ());
    let feed = MockFeedClient::new(&env, &feed_id);
    let id_xlm = BytesN::from_array(&env, &[1; 32]);
    let id_usdc = BytesN::from_array(&env, &[2; 32]);
    feed.set(&id_xlm, &XLM_USD, &NOW);
    feed.set(&id_usdc, &USDC_USD, &NOW);
    let pool_id = env.register(PqSwap, (feed_id, xlm.clone(), usdc.clone(), id_xlm.clone(), id_usdc.clone()));
    Setup { pool: PqSwapClient::new(&env, &pool_id), env, feed, xlm, usdc, id_xlm, id_usdc }
}

fn mint(s: &Setup, token: &Address, to: &Address, amount: i128) {
    StellarAssetClient::new(&s.env, token).mint(to, &amount);
}

fn balance(s: &Setup, token: &Address, who: &Address) -> i128 {
    token::Client::new(&s.env, token).balance(who)
}

/// A pool with 10,000 XLM and 1,000 USDC from one provider.
fn funded<'a>() -> (Setup<'a>, Address) {
    let s = setup();
    let lp = Address::generate(&s.env);
    mint(&s, &s.xlm, &lp, 10_000 * UNIT);
    mint(&s, &s.usdc, &lp, 1_000 * UNIT);
    s.pool.deposit(&lp, &(10_000 * UNIT), &(1_000 * UNIT), &1);
    (s, lp)
}

#[test]
fn swaps_at_the_feed_price_less_the_fee() {
    let (s, _) = funded();
    let user = Address::generate(&s.env);
    mint(&s, &s.xlm, &user, 100 * UNIT);
    // 100 XLM at 0.12 = 12 USDC, less 0.3%.
    let expected = 12 * UNIT * 997 / 1000;
    assert_eq!(s.pool.quote(&s.xlm, &(100 * UNIT)), expected);
    assert_eq!(s.pool.swap(&user, &s.xlm, &(100 * UNIT), &expected), expected);
    assert_eq!(balance(&s, &s.usdc, &user), expected);
    assert_eq!(balance(&s, &s.xlm, &user), 0);
    assert_eq!(s.pool.reserves(), (10_100 * UNIT, 1_000 * UNIT - expected));

    // And back: 10 USDC buys 83.33 XLM, less 0.3%; a big order pays the same price.
    mint(&s, &s.usdc, &user, 10 * UNIT);
    let back = s.pool.swap(&user, &s.usdc, &(10 * UNIT), &0);
    assert_eq!(back, (10 * UNIT * USDC_USD / XLM_USD) * 997 / 1000);
}

#[test]
fn the_vault_authorizes_the_swap_and_only_its_own_payment() {
    let (s, _) = funded();
    let user = Address::generate(&s.env);
    mint(&s, &s.xlm, &user, 10 * UNIT);
    s.pool.swap(&user, &s.xlm, &(10 * UNIT), &1);
    let auths = s.env.auths();
    assert_eq!(auths.len(), 1);
    let (who, root) = &auths[0];
    assert_eq!(who, &user);
    assert_eq!(
        root,
        &AuthorizedInvocation {
            function: AuthorizedFunction::Contract((
                s.pool.address.clone(),
                Symbol::new(&s.env, "swap"),
                (user.clone(), s.xlm.clone(), 10 * UNIT, 1i128).into_val(&s.env),
            )),
            sub_invocations: std::vec![AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    s.xlm.clone(),
                    symbol_short!("transfer"),
                    (user.clone(), s.pool.address.clone(), 10 * UNIT).into_val(&s.env),
                )),
                sub_invocations: std::vec![],
            }],
        }
    );
}

#[test]
fn refuses_below_the_signed_minimum_and_moves_nothing() {
    let (s, _) = funded();
    let user = Address::generate(&s.env);
    mint(&s, &s.xlm, &user, 100 * UNIT);
    let quoted = s.pool.quote(&s.xlm, &(100 * UNIT));
    // The price drops 1% between the quote and the swap.
    s.feed.set(&s.id_xlm, &(XLM_USD * 99 / 100), &NOW);
    assert_eq!(s.pool.try_swap(&user, &s.xlm, &(100 * UNIT), &quoted), Err(Ok(SwapError::PriceMoved)));
    assert_eq!(balance(&s, &s.xlm, &user), 100 * UNIT);
}

#[test]
fn refuses_old_or_missing_prices() {
    let (s, _) = funded();
    let user = Address::generate(&s.env);
    mint(&s, &s.xlm, &user, 100 * UNIT);
    s.feed.set(&s.id_xlm, &XLM_USD, &(NOW - MAX_PRICE_AGE - 1));
    assert_eq!(s.pool.try_quote(&s.xlm, &UNIT), Err(Ok(SwapError::PriceTooOld)));
    assert_eq!(s.pool.try_swap(&user, &s.xlm, &UNIT, &0), Err(Ok(SwapError::PriceTooOld)));
    // Just inside the limit is fine.
    s.feed.set(&s.id_xlm, &XLM_USD, &(NOW - MAX_PRICE_AGE));
    assert!(s.pool.try_quote(&s.xlm, &UNIT).is_ok());
    // The prices stay readable, old or not, for display.
    s.feed.set(&s.id_xlm, &XLM_USD, &(NOW - MAX_PRICE_AGE - 1));
    assert_eq!(s.pool.prices().updated_a, NOW - MAX_PRICE_AGE - 1);
    // A zero or negative price is no price.
    s.feed.set(&s.id_usdc, &0, &NOW);
    assert_eq!(s.pool.try_quote(&s.xlm, &UNIT), Err(Ok(SwapError::PriceUnavailable)));
    assert_eq!(s.pool.try_prices(), Err(Ok(SwapError::PriceUnavailable)));
}

#[test]
fn a_feed_without_the_price_stops_trading() {
    let s = setup();
    let other = BytesN::from_array(&s.env, &[9; 32]);
    let feed = s.feed.address.clone();
    let pool = s.env.register(PqSwap, (feed, s.xlm.clone(), s.usdc.clone(), other, s.id_usdc.clone()));
    let pool = PqSwapClient::new(&s.env, &pool);
    assert_eq!(pool.try_quote(&s.xlm, &UNIT), Err(Ok(SwapError::PriceUnavailable)));
}

#[test]
fn cannot_pay_out_more_than_the_pool_holds() {
    let (s, _) = funded();
    let user = Address::generate(&s.env);
    // 10,000 USDC would buy 83,333 XLM; the pool has 10,000.
    mint(&s, &s.usdc, &user, 10_000 * UNIT);
    assert_eq!(s.pool.try_swap(&user, &s.usdc, &(10_000 * UNIT), &0), Err(Ok(SwapError::NotEnoughLiquidity)));
    assert_eq!(s.pool.try_quote(&s.usdc, &(10_000 * UNIT)), Err(Ok(SwapError::NotEnoughLiquidity)));
    assert_eq!(balance(&s, &s.usdc, &user), 10_000 * UNIT);
}

#[test]
fn rejects_bad_input() {
    let (s, _) = funded();
    let user = Address::generate(&s.env);
    let other = Address::generate(&s.env);
    assert_eq!(s.pool.try_swap(&user, &s.xlm, &0, &0), Err(Ok(SwapError::InvalidAmount)));
    assert_eq!(s.pool.try_swap(&user, &s.xlm, &UNIT, &-1), Err(Ok(SwapError::InvalidAmount)));
    assert_eq!(s.pool.try_swap(&user, &other, &UNIT, &0), Err(Ok(SwapError::UnknownToken)));
    // Too small to be worth anything after the fee.
    assert_eq!(s.pool.try_quote(&s.xlm, &1), Err(Ok(SwapError::InvalidAmount)));
}

#[test]
#[should_panic]
fn the_same_token_twice_is_not_a_pool() {
    let s = setup();
    let feed = s.feed.address.clone();
    s.env.register(PqSwap, (feed, s.xlm.clone(), s.xlm.clone(), s.id_xlm.clone(), s.id_usdc.clone()));
}

#[test]
fn first_deposit_gets_its_value_in_shares_less_the_locked_ones() {
    let (s, lp) = funded();
    // 10,000 XLM at 0.12 + 1,000 USDC = 2,200 USD, less 0.3%.
    let value = 2_200 * UNIT * 997 / 1000;
    assert_eq!(s.pool.shares_of(&lp), value - LOCKED_SHARES);
    assert_eq!(s.pool.total_shares(), value);
}

#[test]
fn anyone_can_add_either_token_and_gets_a_fair_share() {
    let (s, lp) = funded();
    let other = Address::generate(&s.env);
    mint(&s, &s.usdc, &other, 220 * UNIT);
    // Only USDC, worth a tenth of the pool.
    let preview = s.pool.preview_deposit(&0, &(220 * UNIT));
    let got = s.pool.deposit(&other, &0, &(220 * UNIT), &preview);
    assert_eq!(got, preview);
    let total = s.pool.total_shares();
    let ratio = got * 1_000_000 / total;
    // A tenth of the old pool, less the fee, which the old providers keep: a bit under 1/11.
    assert!((90_600..=90_700).contains(&ratio), "{ratio}");
    assert!(s.pool.shares_of(&lp) > got);
    // Asking for more shares than the price gives is refused.
    mint(&s, &s.xlm, &other, 100 * UNIT);
    let p = s.pool.preview_deposit(&(100 * UNIT), &0);
    assert_eq!(s.pool.try_deposit(&other, &(100 * UNIT), &0, &(p + 1)), Err(Ok(SwapError::PriceMoved)));
    assert_eq!(s.pool.try_deposit(&other, &0, &0, &0), Err(Ok(SwapError::InvalidAmount)));
}

#[test]
fn withdrawing_pays_a_share_of_each_token_and_keeps_the_fees() {
    let (s, lp) = funded();
    let user = Address::generate(&s.env);
    mint(&s, &s.xlm, &user, 1_000 * UNIT);
    s.pool.swap(&user, &s.xlm, &(1_000 * UNIT), &0);
    let (ra, rb) = s.pool.reserves();
    let mine = s.pool.shares_of(&lp);
    let total = s.pool.total_shares();
    let (pa, pb) = s.pool.preview_withdraw(&mine);
    assert_eq!((pa, pb), (ra * mine / total, rb * mine / total));
    // The fee stayed in the pool: the provider's share is now worth more than it put in.
    let value = value_of(pa, XLM_USD).unwrap() + value_of(pb, USDC_USD).unwrap();
    assert!(value > 2_200 * UNIT * 997 / 1000 - LOCKED_SHARES, "{value}");

    assert_eq!(s.pool.try_withdraw(&lp, &(mine + 1), &0, &0), Err(Ok(SwapError::NotEnoughShares)));
    assert_eq!(s.pool.try_withdraw(&lp, &mine, &(pa + 1), &0), Err(Ok(SwapError::PriceMoved)));
    assert_eq!(s.pool.withdraw(&lp, &mine, &pa, &pb), (pa, pb));
    assert_eq!(balance(&s, &s.xlm, &lp), pa);
    assert_eq!(balance(&s, &s.usdc, &lp), pb);
    assert_eq!(s.pool.shares_of(&lp), 0);
    assert_eq!(s.pool.total_shares(), LOCKED_SHARES);
    // Someone without shares cannot take any.
    assert_eq!(s.pool.try_withdraw(&user, &1, &0, &0), Err(Ok(SwapError::NotEnoughShares)));
}

#[test]
fn deposit_then_withdraw_is_never_cheaper_than_a_swap() {
    let (s, _) = funded();
    let trader = Address::generate(&s.env);
    mint(&s, &s.xlm, &trader, 1_000 * UNIT);
    // Put in XLM, take out a mix: worth no more than what went in, less the fee.
    let shares = s.pool.deposit(&trader, &(1_000 * UNIT), &0, &0);
    let (a, b) = s.pool.withdraw(&trader, &shares, &0, &0);
    let back = value_of(a, XLM_USD).unwrap() + value_of(b, USDC_USD).unwrap();
    assert!(back <= 120 * UNIT * 997 / 1000, "{back}");
}

#[test]
fn needs_the_accounts_signature() {
    let (s, lp) = funded();
    s.env.set_auths(&[]);
    assert!(s.pool.try_withdraw(&lp, &1, &0, &0).is_err());
    let user = Address::generate(&s.env);
    assert!(s.pool.try_swap(&user, &s.xlm, &UNIT, &0).is_err());
    assert!(s.pool.try_deposit(&user, &UNIT, &0, &0).is_err());
}
