extern crate std;

use soroban_sdk::{
    testutils::{Address as _, AuthorizedFunction, AuthorizedInvocation},
    token::{StellarAssetClient, TokenClient},
    Address, Env, IntoVal, Symbol,
};

use crate::{amount_out, PqSwap, PqSwapArgs, PqSwapClient, SwapError};

struct Setup<'a> {
    env: Env,
    admin: Address,
    a: TokenClient<'a>,
    b: TokenClient<'a>,
    pool: PqSwapClient<'a>,
}

fn setup<'a>() -> Setup<'a> {
    let env = Env::default();
    env.mock_all_auths();
    let issuer = Address::generate(&env);
    let a = env.register_stellar_asset_contract_v2(issuer.clone()).address();
    let b = env.register_stellar_asset_contract_v2(issuer).address();
    let admin = Address::generate(&env);
    StellarAssetClient::new(&env, &a).mint(&admin, &1_000_000_000);
    StellarAssetClient::new(&env, &b).mint(&admin, &1_000_000_000);
    let pool_id = env.register(PqSwap, PqSwapArgs::__constructor(&admin, &a, &b));
    let pool = PqSwapClient::new(&env, &pool_id);
    // 1 A = 2 B.
    pool.deposit(&100_000_000, &200_000_000);
    Setup { a: TokenClient::new(&env, &a), b: TokenClient::new(&env, &b), pool, admin, env }
}

fn funded_user(s: &Setup, amount_a: i128) -> Address {
    let user = Address::generate(&s.env);
    StellarAssetClient::new(&s.env, &s.a.address).mint(&user, &amount_a);
    user
}

#[test]
fn quote_follows_the_constant_product_with_the_fee() {
    // 1000 in against 100_000 / 200_000: 997 * 200_000 / (100_000_000 + 997_000) = 1974.
    assert_eq!(amount_out(1000, 100_000, 200_000), Ok(1974));
    let s = setup();
    assert_eq!(s.pool.quote(&s.a.address, &1_000_000), amount_out(1_000_000, 100_000_000, 200_000_000).unwrap());
}

#[test]
fn a_swap_moves_both_tokens_and_the_reserves() {
    let s = setup();
    let user = funded_user(&s, 1_000_000);
    let quoted = s.pool.quote(&s.a.address, &1_000_000);
    let out = s.pool.swap(&user, &s.a.address, &1_000_000, &quoted);
    assert_eq!(out, quoted);
    assert_eq!(s.a.balance(&user), 0);
    assert_eq!(s.b.balance(&user), out);
    assert_eq!(s.pool.reserves(), (101_000_000, 200_000_000 - out));
    assert_eq!(s.a.balance(&s.pool.address), 101_000_000);
    assert_eq!(s.b.balance(&s.pool.address), 200_000_000 - out);
}

#[test]
fn swapping_back_works_in_the_other_direction() {
    let s = setup();
    let user = funded_user(&s, 1_000_000);
    let got_b = s.pool.swap(&user, &s.a.address, &1_000_000, &0);
    let got_a = s.pool.swap(&user, &s.b.address, &got_b, &0);
    // Two fees and the price impact: always a little less than what went in.
    assert!(got_a < 1_000_000 && got_a > 990_000);
    assert_eq!(s.a.balance(&user), got_a);
    assert_eq!(s.b.balance(&user), 0);
}

#[test]
fn the_vault_signs_the_swap_and_the_payment_under_it() {
    let s = setup();
    let user = funded_user(&s, 1_000_000);
    s.pool.swap(&user, &s.a.address, &1_000_000, &1);
    let auths = s.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(
        auths[0],
        (
            user.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    s.pool.address.clone(),
                    Symbol::new(&s.env, "swap"),
                    (user.clone(), s.a.address.clone(), 1_000_000_i128, 1_i128).into_val(&s.env),
                )),
                sub_invocations: std::vec![AuthorizedInvocation {
                    function: AuthorizedFunction::Contract((
                        s.a.address.clone(),
                        Symbol::new(&s.env, "transfer"),
                        (user.clone(), s.pool.address.clone(), 1_000_000_i128).into_val(&s.env),
                    )),
                    sub_invocations: std::vec![],
                }],
            }
        )
    );
}

#[test]
fn a_price_that_moved_refuses_the_swap_and_moves_nothing() {
    let s = setup();
    let user = funded_user(&s, 1_000_000);
    let quoted = s.pool.quote(&s.a.address, &1_000_000);
    assert_eq!(s.pool.try_swap(&user, &s.a.address, &1_000_000, &(quoted + 1)), Err(Ok(SwapError::PriceMoved)));
    assert_eq!(s.a.balance(&user), 1_000_000);
    assert_eq!(s.pool.reserves(), (100_000_000, 200_000_000));
}

#[test]
fn bad_input_is_refused() {
    let s = setup();
    let user = funded_user(&s, 1_000_000);
    let other = Address::generate(&s.env);
    assert_eq!(s.pool.try_swap(&user, &s.a.address, &0, &0), Err(Ok(SwapError::InvalidAmount)));
    assert_eq!(s.pool.try_swap(&user, &s.a.address, &-5, &0), Err(Ok(SwapError::InvalidAmount)));
    assert_eq!(s.pool.try_swap(&user, &s.a.address, &10, &-1), Err(Ok(SwapError::InvalidAmount)));
    assert_eq!(s.pool.try_swap(&user, &other, &10, &0), Err(Ok(SwapError::UnknownToken)));
    assert_eq!(s.pool.try_quote(&other, &10), Err(Ok(SwapError::UnknownToken)));
    // Too small to buy a single unit.
    assert_eq!(s.pool.try_swap(&user, &s.b.address, &1, &0), Err(Ok(SwapError::NotEnoughLiquidity)));
}

#[test]
fn an_empty_pool_cannot_be_swapped_against() {
    let env = Env::default();
    env.mock_all_auths();
    let issuer = Address::generate(&env);
    let a = env.register_stellar_asset_contract_v2(issuer.clone()).address();
    let b = env.register_stellar_asset_contract_v2(issuer).address();
    let pool = PqSwapClient::new(&env, &env.register(PqSwap, PqSwapArgs::__constructor(&Address::generate(&env), &a, &b)));
    assert_eq!(pool.try_quote(&a, &10), Err(Ok(SwapError::NotEnoughLiquidity)));
}

#[test]
#[should_panic]
fn the_same_token_twice_is_not_a_pool() {
    let env = Env::default();
    let a = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
    env.register(PqSwap, PqSwapArgs::__constructor(&Address::generate(&env), &a, &a));
}

#[test]
fn only_the_admin_moves_liquidity() {
    let s = setup();
    let to = Address::generate(&s.env);
    s.pool.withdraw(&10_000_000, &0, &to);
    assert_eq!(s.env.auths()[0].0, s.admin);
    assert_eq!(s.a.balance(&to), 10_000_000);
    assert_eq!(s.pool.reserves(), (90_000_000, 200_000_000));
    assert_eq!(s.pool.try_withdraw(&100_000_000, &0, &to), Err(Ok(SwapError::NotEnoughLiquidity)));
    assert_eq!(s.pool.try_deposit(&0, &0), Err(Ok(SwapError::InvalidAmount)));
    assert_eq!(s.pool.admin(), s.admin);
}

#[test]
fn huge_amounts_fail_cleanly() {
    assert_eq!(amount_out(i128::MAX / 2, 1_000, 1_000), Err(SwapError::Overflow));
}
