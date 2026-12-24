//! Kikko swap pool.
//!
//! One pool for one pair of tokens (Kikko has one for each pair), priced by a
//! Chainlink on-chain price feed instead of by its own reserves. A swap pays
//! the feed's price minus a 0.3% fee, however small or large the pool is, so a thin pool
//! can never quote a price far from the market.
//!
//! A vault swaps with one post-quantum signature: it approves `swap`, and
//! under it the transfer of what it pays in. What it gets back can never be
//! less than the `min_out` it signed.
//!
//! Anyone can provide liquidity. A deposit of either token, or both, is valued
//! at the feed's price and gets pool shares for that value (less the same
//! 0.3%, so depositing and withdrawing at once is never cheaper than a swap).
//! Withdrawing pays out a share of what the pool holds of each token, without
//! asking the feed. The swap fees stay in the pool and grow every share.
//!
//! The pool refuses to trade when the feed has no price or its price is older
//! than `MAX_PRICE_AGE`.
#![no_std]

soroban_sdk::contractmeta!(key = "Description", val = "Kikko swap pool: price-feed priced pool with open liquidity");

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, token, Address, BytesN, Env,
    I256,
};

/// Fee on swaps and deposits, in thousandths (0.3%).
pub const FEE_PER_MILLE: i128 = 3;
/// Decimals the feed is asked for: prices are USD per whole token, times 10^18.
pub const PRICE_DECIMALS: u32 = 18;
const PRICE_SCALE: i128 = 1_000_000_000_000_000_000;
/// Oldest feed price the pool trades on, in seconds. The feed updates at least
/// once a day and whenever its price moves 0.5%.
pub const MAX_PRICE_AGE: u64 = 25 * 60 * 60;
/// Shares kept by the pool itself on the first deposit, so a share can never
/// be made so valuable that later deposits round down to nothing.
pub const LOCKED_SHARES: i128 = 1_000;

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 7 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;

#[derive(Clone)]
#[contracttype]
pub enum DataKey {
    Feed,
    TokenA,
    TokenB,
    FeedIdA,
    FeedIdB,
    ReserveA,
    ReserveB,
    TotalShares,
    Shares(Address),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum SwapError {
    // Pool errors start at 401 so they cannot be mistaken for others.
    InvalidAmount = 401,
    UnknownToken = 402,
    /// The price moved: the swap or withdrawal would pay out less than signed for.
    PriceMoved = 403,
    /// The pool cannot pay out this much.
    NotEnoughLiquidity = 404,
    SameToken = 405,
    Overflow = 406,
    /// The price feed has no usable price for a token.
    PriceUnavailable = 407,
    /// The price feed's last price is older than `MAX_PRICE_AGE`.
    PriceTooOld = 408,
    /// More shares than the provider holds.
    NotEnoughShares = 409,
}

/// One price from the feed, as the feed returns it.
#[contracttype]
#[derive(Clone, Debug)]
pub struct Round {
    pub round_id: u64,
    pub answer: I256,
    /// Unix seconds.
    pub timestamp: u64,
}

/// The price feed's read interface.
#[allow(dead_code)]
#[contractclient(name = "PriceFeedClient")]
pub trait PriceFeed {
    fn latest_round(env: Env, data_id: BytesN<32>, decimals: u32) -> Round;
}

/// The prices the pool trades at: USD per whole token times 10^18, and when
/// the feed produced them (Unix seconds).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Prices {
    pub price_a: i128,
    pub price_b: i128,
    pub updated_a: u64,
    pub updated_b: u64,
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

#[contractevent(topics = ["deposit"])]
pub struct Deposited {
    #[topic]
    pub provider: Address,
    pub amount_a: i128,
    pub amount_b: i128,
    pub shares: i128,
}

#[contractevent(topics = ["withdraw"])]
pub struct Withdrawn {
    #[topic]
    pub provider: Address,
    pub amount_a: i128,
    pub amount_b: i128,
    pub shares: i128,
}

fn extend_instance(env: &Env) {
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn get<T: soroban_sdk::TryFromVal<Env, soroban_sdk::Val>>(env: &Env, key: DataKey) -> T {
    env.storage().instance().get(&key).unwrap()
}

fn mul(a: i128, b: i128) -> Result<i128, SwapError> {
    a.checked_mul(b).ok_or(SwapError::Overflow)
}

fn add(a: i128, b: i128) -> Result<i128, SwapError> {
    a.checked_add(b).ok_or(SwapError::Overflow)
}

/// What `amount_in` of a token priced `price_in` buys of a token priced
/// `price_out`, after the fee. Rounds down, so the pool never pays out more
/// than it should.
pub fn amount_out(amount_in: i128, price_in: i128, price_out: i128) -> Result<i128, SwapError> {
    if amount_in <= 0 {
        return Err(SwapError::InvalidAmount);
    }
    if price_in <= 0 || price_out <= 0 {
        return Err(SwapError::PriceUnavailable);
    }
    let gross = mul(amount_in, price_in)? / price_out;
    let out = mul(gross, 1000 - FEE_PER_MILLE)? / 1000;
    if out <= 0 {
        return Err(SwapError::InvalidAmount);
    }
    Ok(out)
}

/// The USD value of `amount` of a token priced `price`, in units of 10^-7 USD
/// (the same scale as the tokens' own amounts).
pub fn value_of(amount: i128, price: i128) -> Result<i128, SwapError> {
    Ok(mul(amount, price)? / PRICE_SCALE)
}

/// Shares a deposit worth `value` gets from a pool worth `pool_value` that has
/// `total` shares out. The first deposit keeps `LOCKED_SHARES` in the pool.
///
/// The deposit's fee joins the pool before the shares are counted, so the new
/// shares are worth exactly the deposit less the fee: none of the fee comes
/// back to the depositor.
pub fn shares_for(value: i128, pool_value: i128, total: i128) -> Result<i128, SwapError> {
    let net = mul(value, 1000 - FEE_PER_MILLE)? / 1000;
    let shares = if total == 0 {
        net - LOCKED_SHARES
    } else {
        if pool_value <= 0 {
            return Err(SwapError::NotEnoughLiquidity);
        }
        mul(net, total)? / add(pool_value, value - net)?
    };
    if shares <= 0 {
        return Err(SwapError::InvalidAmount);
    }
    Ok(shares)
}

#[contract]
pub struct PqSwap;

impl PqSwap {
    fn tokens_of(env: &Env) -> (Address, Address) {
        (get(env, DataKey::TokenA), get(env, DataKey::TokenB))
    }

    fn read_price(env: &Env, feed: &Address, id: BytesN<32>) -> Result<(i128, u64), SwapError> {
        let round = match PriceFeedClient::new(env, feed).try_latest_round(&id, &PRICE_DECIMALS) {
            Ok(Ok(r)) => r,
            _ => return Err(SwapError::PriceUnavailable),
        };
        let price = round.answer.to_i128().ok_or(SwapError::PriceUnavailable)?;
        if price <= 0 {
            return Err(SwapError::PriceUnavailable);
        }
        Ok((price, round.timestamp))
    }

    fn current_prices(env: &Env) -> Result<Prices, SwapError> {
        let feed: Address = get(env, DataKey::Feed);
        let (price_a, updated_a) = Self::read_price(env, &feed, get(env, DataKey::FeedIdA))?;
        let (price_b, updated_b) = Self::read_price(env, &feed, get(env, DataKey::FeedIdB))?;
        Ok(Prices { price_a, price_b, updated_a, updated_b })
    }

    /// The feed's prices, refused when either is older than `MAX_PRICE_AGE`.
    fn fresh_prices(env: &Env) -> Result<Prices, SwapError> {
        let p = Self::current_prices(env)?;
        let now = env.ledger().timestamp();
        for updated in [p.updated_a, p.updated_b] {
            if now > updated && now - updated > MAX_PRICE_AGE {
                return Err(SwapError::PriceTooOld);
            }
        }
        Ok(p)
    }

    /// For `token_in`: (is token A, price in, price out, reserve out, the other token).
    fn sides(env: &Env, token_in: &Address, p: &Prices) -> Result<(bool, i128, i128, i128, Address), SwapError> {
        let (a, b) = Self::tokens_of(env);
        if *token_in == a {
            Ok((true, p.price_a, p.price_b, get(env, DataKey::ReserveB), b))
        } else if *token_in == b {
            Ok((false, p.price_b, p.price_a, get(env, DataKey::ReserveA), a))
        } else {
            Err(SwapError::UnknownToken)
        }
    }

    fn set_reserves(env: &Env, ra: i128, rb: i128) {
        env.storage().instance().set(&DataKey::ReserveA, &ra);
        env.storage().instance().set(&DataKey::ReserveB, &rb);
    }

    fn pool_value(env: &Env, p: &Prices) -> Result<i128, SwapError> {
        let ra: i128 = get(env, DataKey::ReserveA);
        let rb: i128 = get(env, DataKey::ReserveB);
        add(value_of(ra, p.price_a)?, value_of(rb, p.price_b)?)
    }

    fn deposit_shares(env: &Env, amount_a: i128, amount_b: i128, p: &Prices) -> Result<i128, SwapError> {
        if amount_a < 0 || amount_b < 0 || (amount_a == 0 && amount_b == 0) {
            return Err(SwapError::InvalidAmount);
        }
        let value = add(value_of(amount_a, p.price_a)?, value_of(amount_b, p.price_b)?)?;
        let total: i128 = get(env, DataKey::TotalShares);
        shares_for(value, Self::pool_value(env, p)?, total)
    }

    fn shares_key(provider: &Address) -> DataKey {
        DataKey::Shares(provider.clone())
    }

    fn read_shares(env: &Env, provider: &Address) -> i128 {
        let key = Self::shares_key(provider);
        let shares = env.storage().persistent().get(&key).unwrap_or(0);
        if shares > 0 {
            env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        }
        shares
    }

    fn write_shares(env: &Env, provider: &Address, shares: i128) {
        let key = Self::shares_key(provider);
        if shares == 0 {
            env.storage().persistent().remove(&key);
        } else {
            env.storage().persistent().set(&key, &shares);
            env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        }
    }
}

#[contractimpl]
impl PqSwap {
    /// `feed` is the price feed; `feed_a` and `feed_b` are the ids of the
    /// USD price of token A and of token B on it.
    pub fn __constructor(
        env: Env,
        feed: Address,
        token_a: Address,
        token_b: Address,
        feed_a: BytesN<32>,
        feed_b: BytesN<32>,
    ) -> Result<(), SwapError> {
        if token_a == token_b {
            return Err(SwapError::SameToken);
        }
        let s = env.storage().instance();
        s.set(&DataKey::Feed, &feed);
        s.set(&DataKey::TokenA, &token_a);
        s.set(&DataKey::TokenB, &token_b);
        s.set(&DataKey::FeedIdA, &feed_a);
        s.set(&DataKey::FeedIdB, &feed_b);
        s.set(&DataKey::TotalShares, &0i128);
        Self::set_reserves(&env, 0, 0);
        extend_instance(&env);
        Ok(())
    }

    /// Swaps `amount_in` of `token_in` from `account` for the other token at
    /// the feed's price. Fails, moving nothing, when the result would be below
    /// `min_out` or more than the pool holds.
    pub fn swap(env: Env, account: Address, token_in: Address, amount_in: i128, min_out: i128) -> Result<i128, SwapError> {
        account.require_auth();
        if amount_in <= 0 || min_out < 0 {
            return Err(SwapError::InvalidAmount);
        }
        let p = Self::fresh_prices(&env)?;
        let (in_is_a, price_in, price_out, reserve_out, token_out) = Self::sides(&env, &token_in, &p)?;
        let out = amount_out(amount_in, price_in, price_out)?;
        if out > reserve_out {
            return Err(SwapError::NotEnoughLiquidity);
        }
        if out < min_out {
            return Err(SwapError::PriceMoved);
        }
        let pool = env.current_contract_address();
        token::Client::new(&env, &token_in).transfer(&account, &pool, &amount_in);
        token::Client::new(&env, &token_out).transfer(&pool, &account, &out);
        let ra: i128 = get(&env, DataKey::ReserveA);
        let rb: i128 = get(&env, DataKey::ReserveB);
        if in_is_a {
            Self::set_reserves(&env, add(ra, amount_in)?, rb - out);
        } else {
            Self::set_reserves(&env, ra - out, add(rb, amount_in)?);
        }
        extend_instance(&env);
        Swapped { account, token_in, amount_in, token_out, amount_out: out }.publish(&env);
        Ok(out)
    }

    /// What `amount_in` of `token_in` would get right now.
    pub fn quote(env: Env, token_in: Address, amount_in: i128) -> Result<i128, SwapError> {
        let p = Self::fresh_prices(&env)?;
        let (_, price_in, price_out, reserve_out, _) = Self::sides(&env, &token_in, &p)?;
        let out = amount_out(amount_in, price_in, price_out)?;
        if out > reserve_out {
            return Err(SwapError::NotEnoughLiquidity);
        }
        Ok(out)
    }

    /// The feed's current prices and when they were produced, fresh or not.
    pub fn prices(env: Env) -> Result<Prices, SwapError> {
        Self::current_prices(&env)
    }

    /// Adds liquidity from `provider`: either token or both. Returns the
    /// shares it got; fails, moving nothing, below `min_shares`.
    pub fn deposit(
        env: Env,
        provider: Address,
        amount_a: i128,
        amount_b: i128,
        min_shares: i128,
    ) -> Result<i128, SwapError> {
        provider.require_auth();
        let p = Self::fresh_prices(&env)?;
        let shares = Self::deposit_shares(&env, amount_a, amount_b, &p)?;
        if shares < min_shares {
            return Err(SwapError::PriceMoved);
        }
        let (a, b) = Self::tokens_of(&env);
        let pool = env.current_contract_address();
        if amount_a > 0 {
            token::Client::new(&env, &a).transfer(&provider, &pool, &amount_a);
        }
        if amount_b > 0 {
            token::Client::new(&env, &b).transfer(&provider, &pool, &amount_b);
        }
        let ra: i128 = get(&env, DataKey::ReserveA);
        let rb: i128 = get(&env, DataKey::ReserveB);
        Self::set_reserves(&env, add(ra, amount_a)?, add(rb, amount_b)?);
        let total: i128 = get(&env, DataKey::TotalShares);
        // The first deposit also creates the shares the pool keeps for itself.
        let minted = if total == 0 { add(shares, LOCKED_SHARES)? } else { shares };
        env.storage().instance().set(&DataKey::TotalShares, &add(total, minted)?);
        Self::write_shares(&env, &provider, add(Self::read_shares(&env, &provider), shares)?);
        extend_instance(&env);
        Deposited { provider, amount_a, amount_b, shares }.publish(&env);
        Ok(shares)
    }

    /// Shares a deposit of these amounts would get right now.
    pub fn preview_deposit(env: Env, amount_a: i128, amount_b: i128) -> Result<i128, SwapError> {
        let p = Self::fresh_prices(&env)?;
        Self::deposit_shares(&env, amount_a, amount_b, &p)
    }

    /// Takes `shares` out for `provider`: that share of what the pool holds of
    /// each token. Fails, moving nothing, below `min_a` or `min_b`.
    pub fn withdraw(
        env: Env,
        provider: Address,
        shares: i128,
        min_a: i128,
        min_b: i128,
    ) -> Result<(i128, i128), SwapError> {
        provider.require_auth();
        if shares <= 0 || min_a < 0 || min_b < 0 {
            return Err(SwapError::InvalidAmount);
        }
        let held = Self::read_shares(&env, &provider);
        if shares > held {
            return Err(SwapError::NotEnoughShares);
        }
        let (out_a, out_b) = Self::preview_withdraw(env.clone(), shares)?;
        if out_a < min_a || out_b < min_b {
            return Err(SwapError::PriceMoved);
        }
        let (a, b) = Self::tokens_of(&env);
        let pool = env.current_contract_address();
        if out_a > 0 {
            token::Client::new(&env, &a).transfer(&pool, &provider, &out_a);
        }
        if out_b > 0 {
            token::Client::new(&env, &b).transfer(&pool, &provider, &out_b);
        }
        let ra: i128 = get(&env, DataKey::ReserveA);
        let rb: i128 = get(&env, DataKey::ReserveB);
        Self::set_reserves(&env, ra - out_a, rb - out_b);
        let total: i128 = get(&env, DataKey::TotalShares);
        env.storage().instance().set(&DataKey::TotalShares, &(total - shares));
        Self::write_shares(&env, &provider, held - shares);
        extend_instance(&env);
        Withdrawn { provider, amount_a: out_a, amount_b: out_b, shares }.publish(&env);
        Ok((out_a, out_b))
    }

    /// What `shares` would take out right now, of token A and of token B.
    pub fn preview_withdraw(env: Env, shares: i128) -> Result<(i128, i128), SwapError> {
        let total: i128 = get(&env, DataKey::TotalShares);
        if shares <= 0 || shares > total {
            return Err(SwapError::InvalidAmount);
        }
        let ra: i128 = get(&env, DataKey::ReserveA);
        let rb: i128 = get(&env, DataKey::ReserveB);
        Ok((mul(ra, shares)? / total, mul(rb, shares)? / total))
    }

    /// The shares `provider` holds.
    pub fn shares_of(env: Env, provider: Address) -> i128 {
        Self::read_shares(&env, &provider)
    }

    /// All shares out, including the ones the pool keeps.
    pub fn total_shares(env: Env) -> i128 {
        get(&env, DataKey::TotalShares)
    }

    /// The two tokens, in pool order.
    pub fn tokens(env: Env) -> (Address, Address) {
        Self::tokens_of(&env)
    }

    /// What the pool holds of each token, in pool order.
    pub fn reserves(env: Env) -> (i128, i128) {
        (get(&env, DataKey::ReserveA), get(&env, DataKey::ReserveB))
    }

    /// The price feed the pool reads.
    pub fn feed(env: Env) -> Address {
        get(&env, DataKey::Feed)
    }
}

#[cfg(test)]
mod test;
