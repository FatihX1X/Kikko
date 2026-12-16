//! Kikko swap pool.
//!
//! A constant-product pool for one pair of tokens (XLM and USDC in Kikko).
//! A vault swaps with one post-quantum signature: it approves `swap`, and
//! under it the transfer of what it pays in. What it gets back can never be
//! less than the `min_out` it signed, so a price that moves between the quote
//! and the swap cannot cost more than the user agreed to.
//!
//! Liquidity comes from the pool's admin only; there are no shares. Each swap
//! pays a 0.3% fee that stays in the pool.
#![no_std]

soroban_sdk::contractmeta!(key = "Description", val = "Kikko swap pool: constant-product pool for one token pair");

use soroban_sdk::{contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Env};

/// Fee kept by the pool, in thousandths of the amount paid in (0.3%).
pub const FEE_PER_MILLE: i128 = 3;

const DAY_IN_LEDGERS: u32 = 17_280;
const INSTANCE_TTL_THRESHOLD: u32 = 7 * DAY_IN_LEDGERS;
const INSTANCE_TTL_EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;

#[derive(Clone)]
#[contracttype]
pub enum DataKey {
    Admin,
    TokenA,
    TokenB,
    ReserveA,
    ReserveB,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum SwapError {
    // Pool errors start at 401 so they cannot be mistaken for others.
    InvalidAmount = 401,
    UnknownToken = 402,
    /// The price moved: the swap would pay out less than `min_out`.
    PriceMoved = 403,
    /// The pool cannot pay out this much.
    NotEnoughLiquidity = 404,
    SameToken = 405,
    Overflow = 406,
}

#[contractevent(topics = ["swap"])]
pub struct Swapped {
    #[topic]
    pub account: Address,
    pub token_in: Address,
    pub amount_in: i128,
    pub token_out: Address,
    pub amount_out: i128,
}

#[contractevent(topics = ["liquidity"])]
pub struct LiquidityChanged {
    pub reserve_a: i128,
    pub reserve_b: i128,
}

fn extend_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND_TO);
}

fn get<T: soroban_sdk::TryFromVal<Env, soroban_sdk::Val>>(env: &Env, key: DataKey) -> T {
    env.storage().instance().get(&key).unwrap()
}

/// What `amount_in` buys from a pool holding `reserve_in` and `reserve_out`,
/// after the fee. Rounds down, so the pool never pays out more than it should.
pub fn amount_out(amount_in: i128, reserve_in: i128, reserve_out: i128) -> Result<i128, SwapError> {
    if amount_in <= 0 {
        return Err(SwapError::InvalidAmount);
    }
    if reserve_in <= 0 || reserve_out <= 0 {
        return Err(SwapError::NotEnoughLiquidity);
    }
    let in_with_fee = amount_in
        .checked_mul(1000 - FEE_PER_MILLE)
        .ok_or(SwapError::Overflow)?;
    let numerator = in_with_fee.checked_mul(reserve_out).ok_or(SwapError::Overflow)?;
    let denominator = reserve_in
        .checked_mul(1000)
        .and_then(|r| r.checked_add(in_with_fee))
        .ok_or(SwapError::Overflow)?;
    let out = numerator / denominator;
    if out <= 0 || out >= reserve_out {
        return Err(SwapError::NotEnoughLiquidity);
    }
    Ok(out)
}

#[contract]
pub struct PqSwap;

impl PqSwap {
    /// The pool's side of `token`: (is token A, reserve in, reserve out, the other token).
    fn sides(env: &Env, token: &Address) -> Result<(bool, i128, i128, Address), SwapError> {
        let a: Address = get(env, DataKey::TokenA);
        let b: Address = get(env, DataKey::TokenB);
        let ra: i128 = get(env, DataKey::ReserveA);
        let rb: i128 = get(env, DataKey::ReserveB);
        if *token == a {
            Ok((true, ra, rb, b))
        } else if *token == b {
            Ok((false, rb, ra, a))
        } else {
            Err(SwapError::UnknownToken)
        }
    }

    fn set_reserves(env: &Env, ra: i128, rb: i128) {
        env.storage().instance().set(&DataKey::ReserveA, &ra);
        env.storage().instance().set(&DataKey::ReserveB, &rb);
    }
}

#[contractimpl]
impl PqSwap {
    pub fn __constructor(env: Env, admin: Address, token_a: Address, token_b: Address) -> Result<(), SwapError> {
        if token_a == token_b {
            return Err(SwapError::SameToken);
        }
        let s = env.storage().instance();
        s.set(&DataKey::Admin, &admin);
        s.set(&DataKey::TokenA, &token_a);
        s.set(&DataKey::TokenB, &token_b);
        Self::set_reserves(&env, 0, 0);
        extend_instance(&env);
        Ok(())
    }

    /// Swaps `amount_in` of `token_in` from `account` for the other token.
    /// Fails, moving nothing, when the result would be below `min_out`.
    pub fn swap(env: Env, account: Address, token_in: Address, amount_in: i128, min_out: i128) -> Result<i128, SwapError> {
        account.require_auth();
        if amount_in <= 0 || min_out < 0 {
            return Err(SwapError::InvalidAmount);
        }
        let (in_is_a, reserve_in, reserve_out, token_out) = Self::sides(&env, &token_in)?;
        let out = amount_out(amount_in, reserve_in, reserve_out)?;
        if out < min_out {
            return Err(SwapError::PriceMoved);
        }
        let new_in = reserve_in.checked_add(amount_in).ok_or(SwapError::Overflow)?;
        let new_out = reserve_out - out;
        let pool = env.current_contract_address();
        token::Client::new(&env, &token_in).transfer(&account, &pool, &amount_in);
        token::Client::new(&env, &token_out).transfer(&pool, &account, &out);
        if in_is_a {
            Self::set_reserves(&env, new_in, new_out);
        } else {
            Self::set_reserves(&env, new_out, new_in);
        }
        extend_instance(&env);
        Swapped { account, token_in, amount_in, token_out, amount_out: out }.publish(&env);
        Ok(out)
    }

    /// What `amount_in` of `token_in` would get right now.
    pub fn quote(env: Env, token_in: Address, amount_in: i128) -> Result<i128, SwapError> {
        let (_, reserve_in, reserve_out, _) = Self::sides(&env, &token_in)?;
        amount_out(amount_in, reserve_in, reserve_out)
    }

    /// The two tokens, in pool order.
    pub fn tokens(env: Env) -> (Address, Address) {
        (get(&env, DataKey::TokenA), get(&env, DataKey::TokenB))
    }

    /// What the pool holds of each token, in pool order.
    pub fn reserves(env: Env) -> (i128, i128) {
        (get(&env, DataKey::ReserveA), get(&env, DataKey::ReserveB))
    }

    pub fn admin(env: Env) -> Address {
        get(&env, DataKey::Admin)
    }

    /// The admin adds liquidity from its own balance.
    pub fn deposit(env: Env, amount_a: i128, amount_b: i128) -> Result<(), SwapError> {
        let admin: Address = get(&env, DataKey::Admin);
        admin.require_auth();
        if amount_a < 0 || amount_b < 0 || (amount_a == 0 && amount_b == 0) {
            return Err(SwapError::InvalidAmount);
        }
        let (ra, rb) = Self::reserves(env.clone());
        let ra = ra.checked_add(amount_a).ok_or(SwapError::Overflow)?;
        let rb = rb.checked_add(amount_b).ok_or(SwapError::Overflow)?;
        let pool = env.current_contract_address();
        if amount_a > 0 {
            token::Client::new(&env, &get(&env, DataKey::TokenA)).transfer(&admin, &pool, &amount_a);
        }
        if amount_b > 0 {
            token::Client::new(&env, &get(&env, DataKey::TokenB)).transfer(&admin, &pool, &amount_b);
        }
        Self::set_reserves(&env, ra, rb);
        extend_instance(&env);
        LiquidityChanged { reserve_a: ra, reserve_b: rb }.publish(&env);
        Ok(())
    }

    /// The admin takes liquidity out to `to`.
    pub fn withdraw(env: Env, amount_a: i128, amount_b: i128, to: Address) -> Result<(), SwapError> {
        let admin: Address = get(&env, DataKey::Admin);
        admin.require_auth();
        let (ra, rb) = Self::reserves(env.clone());
        if amount_a < 0 || amount_b < 0 || (amount_a == 0 && amount_b == 0) {
            return Err(SwapError::InvalidAmount);
        }
        if amount_a > ra || amount_b > rb {
            return Err(SwapError::NotEnoughLiquidity);
        }
        let pool = env.current_contract_address();
        if amount_a > 0 {
            token::Client::new(&env, &get(&env, DataKey::TokenA)).transfer(&pool, &to, &amount_a);
        }
        if amount_b > 0 {
            token::Client::new(&env, &get(&env, DataKey::TokenB)).transfer(&pool, &to, &amount_b);
        }
        Self::set_reserves(&env, ra - amount_a, rb - amount_b);
        extend_instance(&env);
        LiquidityChanged { reserve_a: ra - amount_a, reserve_b: rb - amount_b }.publish(&env);
        Ok(())
    }
}

#[cfg(test)]
mod test;
