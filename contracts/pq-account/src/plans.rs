//! Payments that run later without the owner: repeating payments and swap
//! limit orders.
//!
//! **Repeating payments.** The owner signs once: send `amount` of `token` to
//! `to` every `interval` seconds, starting at `next_at`, `count` times (0 for
//! until cancelled). When one is due, anyone may call `pay_recurring` and the
//! vault pays it out itself. No signature is kept anywhere, so whoever calls
//! it can only make the vault do what the owner already approved, and never
//! early.
//!
//! **Limit orders.** The owner signs once: swap `amount_in` of `token_in` in
//! `pool` as soon as that gets at least `min_out` back, until `expires_at`.
//! Anyone may call `fill_order`; the pool refuses (and nothing moves) while
//! its price is worse than the order's.
//!
//! Both are charged against the guard's daily allowance like any other send,
//! and a recovery clears them, so a stolen key cannot use them to get around
//! the waiting period.
//!
//! An agent key may set them up too, within its policy. Each payment of an
//! agent's plan is then also charged to that agent's limit when it runs, and
//! the plan ends when the agent expires or is revoked.

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contractclient, contractevent, contractimpl, contracttype,
    token::TokenClient,
    vec, Address, BytesN, Env, IntoVal, MuxedAddress, Symbol, Vec,
};

use crate::{
    auth_agent, charge_agent, extend_instance,
    security::{charge_outflow, check_not_locked}, AccountError, DataKey, PqAccount,
    PqAccountArgs, PqAccountClient,
};

/// Most repeating payments and open orders one vault can have.
pub const MAX_RECURRING: u32 = 10;
pub const MAX_ORDERS: u32 = 10;
/// Shortest and longest time between two repeating payments, in seconds.
pub const MIN_INTERVAL: u64 = 60;
pub const MAX_INTERVAL: u64 = 366 * 24 * 60 * 60;
/// Longest an order can stay open, in seconds.
pub const MAX_ORDER_LIFETIME: u64 = 366 * 24 * 60 * 60;

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct RecurringPayment {
    pub id: u64,
    pub token: Address,
    pub to: Address,
    pub amount: i128,
    /// Seconds between payments.
    pub interval: u64,
    /// When the next payment is due, Unix seconds.
    pub next_at: u64,
    /// Payments still to make; 0 means until cancelled.
    pub remaining: u32,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct LimitOrder {
    pub id: u64,
    /// The swap pool to trade in.
    pub pool: Address,
    pub token_in: Address,
    pub amount_in: i128,
    /// The least the swap must return; it does not run for less.
    pub min_out: i128,
    /// Unix seconds after which the order can no longer fill.
    pub expires_at: u64,
}

#[contractevent(topics = ["recurring_added"])]
pub struct RecurringAdded {
    #[topic]
    pub id: u64,
    pub token: Address,
    pub to: Address,
    pub amount: i128,
    pub interval: u64,
    pub next_at: u64,
}

#[contractevent(topics = ["recurring_paid"])]
pub struct RecurringPaid {
    #[topic]
    pub id: u64,
    pub amount: i128,
}

#[contractevent(topics = ["recurring_cancelled"])]
pub struct RecurringCancelled {
    #[topic]
    pub id: u64,
}

#[contractevent(topics = ["order_placed"])]
pub struct OrderPlaced {
    #[topic]
    pub id: u64,
    pub token_in: Address,
    pub amount_in: i128,
    pub min_out: i128,
    pub expires_at: u64,
}

#[contractevent(topics = ["order_filled"])]
pub struct OrderFilled {
    #[topic]
    pub id: u64,
    pub amount_out: i128,
}

#[contractevent(topics = ["order_closed"])]
pub struct OrderClosed {
    #[topic]
    pub id: u64,
    /// True when it ran out of time, false when the owner cancelled it.
    pub expired: bool,
}

/// The part of the swap pool an order trades through.
#[contractclient(name = "PoolClient")]
pub trait PoolInterface {
    fn swap(env: Env, account: Address, token_in: Address, amount_in: i128, min_out: i128) -> i128;
}

fn now(env: &Env) -> u64 {
    env.ledger().timestamp()
}

fn recurring_list(env: &Env) -> Vec<RecurringPayment> {
    env.storage().instance().get(&DataKey::Recurring).unwrap_or(Vec::new(env))
}

fn order_list(env: &Env) -> Vec<LimitOrder> {
    env.storage().instance().get(&DataKey::Orders).unwrap_or(Vec::new(env))
}

fn next_id(env: &Env, key: &DataKey) -> u64 {
    let id: u64 = env.storage().instance().get(key).unwrap_or(1);
    env.storage().instance().set(key, &(id + 1));
    id
}

/// Drops every repeating payment and order: done when the vault is recovered.
pub(crate) fn clear_plans(env: &Env) {
    for p in recurring_list(env).iter() {
        env.storage().instance().remove(&DataKey::RecurringAgent(p.id));
    }
    for o in order_list(env).iter() {
        env.storage().instance().remove(&DataKey::OrderAgent(o.id));
    }
    env.storage().instance().remove(&DataKey::Recurring);
    env.storage().instance().remove(&DataKey::Orders);
}

fn agent_of(env: &Env, key: &DataKey) -> Option<BytesN<32>> {
    env.storage().instance().get(key)
}

/// Drops the repeating payments and orders `agent` set up: done when it is revoked.
pub(crate) fn drop_agent_plans(env: &Env, agent: &BytesN<32>) {
    let mut kept = Vec::new(env);
    for p in recurring_list(env).iter() {
        let key = DataKey::RecurringAgent(p.id);
        if agent_of(env, &key).as_ref() == Some(agent) {
            env.storage().instance().remove(&key);
            RecurringCancelled { id: p.id }.publish(env);
        } else {
            kept.push_back(p);
        }
    }
    env.storage().instance().set(&DataKey::Recurring, &kept);
    let mut kept = Vec::new(env);
    for o in order_list(env).iter() {
        let key = DataKey::OrderAgent(o.id);
        if agent_of(env, &key).as_ref() == Some(agent) {
            env.storage().instance().remove(&key);
            OrderClosed { id: o.id, expired: false }.publish(env);
        } else {
            kept.push_back(o);
        }
    }
    env.storage().instance().set(&DataKey::Orders, &kept);
}

/// Charges a plan's payment to the agent that set it up, if one did. `Ok(false)`
/// when that agent is gone or expired: the plan has ended.
fn charge_plan_agent(env: &Env, key: &DataKey, token: &Address, amount: i128) -> Result<bool, AccountError> {
    let Some(agent) = agent_of(env, key) else {
        return Ok(true);
    };
    match charge_agent(env, &agent, token, amount) {
        Ok(()) => Ok(true),
        Err(AccountError::UnknownAgent) | Err(AccountError::AgentExpired) => Ok(false),
        Err(e) => Err(e),
    }
}

#[contractimpl]
impl PqAccount {
    // ------------------------------------------------- repeating payments

    /// Pays `amount` of `token` to `to` every `interval` seconds, the first
    /// time at `first_at` (now or later), `count` times or, with 0, until
    /// cancelled. Must be authorized by the owner. Returns its id.
    pub fn add_recurring(
        env: Env,
        token: Address,
        to: Address,
        amount: i128,
        interval: u64,
        first_at: u64,
        count: u32,
    ) -> Result<u64, AccountError> {
        let this = env.current_contract_address();
        this.require_auth();
        if amount <= 0 || to == this || !(MIN_INTERVAL..=MAX_INTERVAL).contains(&interval) {
            return Err(AccountError::InvalidRecurring);
        }
        let mut list = recurring_list(&env);
        if list.len() >= MAX_RECURRING {
            return Err(AccountError::TooManyRecurring);
        }
        let id = next_id(&env, &DataKey::NextRecurring);
        let next_at = first_at.max(now(&env));
        list.push_back(RecurringPayment {
            id,
            token: token.clone(),
            to: to.clone(),
            amount,
            interval,
            next_at,
            remaining: count,
        });
        env.storage().instance().set(&DataKey::Recurring, &list);
        if let Some(agent) = auth_agent(&env) {
            env.storage().instance().set(&DataKey::RecurringAgent(id), &agent);
        }
        extend_instance(&env);
        RecurringAdded {
            id,
            token,
            to,
            amount,
            interval,
            next_at,
        }
        .publish(&env);
        Ok(id)
    }

    /// Makes a repeating payment that is due. Anyone may call this. Pays one
    /// payment per call; one that was missed can be caught up by calling again.
    pub fn pay_recurring(env: Env, id: u64) -> Result<(), AccountError> {
        check_not_locked(&env)?;
        let mut list = recurring_list(&env);
        let index = list
            .iter()
            .position(|p| p.id == id)
            .ok_or(AccountError::UnknownRecurring)? as u32;
        let mut p = list.get_unchecked(index);
        if now(&env) < p.next_at {
            return Err(AccountError::NotReady);
        }
        let agent_key = DataKey::RecurringAgent(id);
        if !charge_plan_agent(&env, &agent_key, &p.token, p.amount)? {
            // The agent that set it up is gone: so is the plan.
            list.remove(index);
            env.storage().instance().set(&DataKey::Recurring, &list);
            env.storage().instance().remove(&agent_key);
            RecurringCancelled { id }.publish(&env);
            return Ok(());
        }
        // Held to the daily allowance, like a send the owner signs now.
        charge_outflow(&env, &p.token, p.amount)?;
        if p.remaining == 1 {
            list.remove(index);
            env.storage().instance().remove(&agent_key);
        } else {
            if p.remaining > 1 {
                p.remaining -= 1;
            }
            p.next_at = p.next_at.saturating_add(p.interval);
            list.set(index, p.clone());
        }
        env.storage().instance().set(&DataKey::Recurring, &list);
        extend_instance(&env);
        TokenClient::new(&env, &p.token).transfer(
            &env.current_contract_address(),
            MuxedAddress::from(p.to.clone()),
            &p.amount,
        );
        RecurringPaid {
            id,
            amount: p.amount,
        }
        .publish(&env);
        Ok(())
    }

    /// Stops a repeating payment. Must be authorized by the owner.
    pub fn cancel_recurring(env: Env, id: u64) -> Result<(), AccountError> {
        env.current_contract_address().require_auth();
        let mut list = recurring_list(&env);
        let index = list
            .iter()
            .position(|p| p.id == id)
            .ok_or(AccountError::UnknownRecurring)? as u32;
        list.remove(index);
        env.storage().instance().set(&DataKey::Recurring, &list);
        env.storage().instance().remove(&DataKey::RecurringAgent(id));
        extend_instance(&env);
        RecurringCancelled { id }.publish(&env);
        Ok(())
    }

    /// The repeating payments.
    pub fn recurring(env: Env) -> Vec<RecurringPayment> {
        recurring_list(&env)
    }

    // -------------------------------------------------------- limit orders

    /// Swaps `amount_in` of `token_in` in `pool` once that returns at least
    /// `min_out`, until `expires_at`. Must be authorized by the owner. The
    /// funds stay in the vault until the order fills. Returns its id.
    pub fn place_order(
        env: Env,
        pool: Address,
        token_in: Address,
        amount_in: i128,
        min_out: i128,
        expires_at: u64,
    ) -> Result<u64, AccountError> {
        let this = env.current_contract_address();
        this.require_auth();
        let t = now(&env);
        if amount_in <= 0
            || min_out <= 0
            || pool == this
            || expires_at <= t
            || expires_at - t > MAX_ORDER_LIFETIME
        {
            return Err(AccountError::InvalidOrder);
        }
        let mut list = order_list(&env);
        if list.len() >= MAX_ORDERS {
            return Err(AccountError::TooManyOrders);
        }
        let id = next_id(&env, &DataKey::NextOrder);
        list.push_back(LimitOrder {
            id,
            pool,
            token_in: token_in.clone(),
            amount_in,
            min_out,
            expires_at,
        });
        env.storage().instance().set(&DataKey::Orders, &list);
        if let Some(agent) = auth_agent(&env) {
            env.storage().instance().set(&DataKey::OrderAgent(id), &agent);
        }
        extend_instance(&env);
        OrderPlaced {
            id,
            token_in,
            amount_in,
            min_out,
            expires_at,
        }
        .publish(&env);
        Ok(id)
    }

    /// Fills an order if the pool now pays at least its price. Anyone may
    /// call this. Fails, moving nothing, while the price is worse. An order
    /// past its time is closed instead and 0 is returned.
    pub fn fill_order(env: Env, id: u64) -> Result<i128, AccountError> {
        check_not_locked(&env)?;
        let mut list = order_list(&env);
        let index = list
            .iter()
            .position(|o| o.id == id)
            .ok_or(AccountError::UnknownOrder)? as u32;
        let o = list.get_unchecked(index);
        list.remove(index);
        env.storage().instance().set(&DataKey::Orders, &list);
        extend_instance(&env);
        let agent_key = DataKey::OrderAgent(id);
        if now(&env) > o.expires_at || !charge_plan_agent(&env, &agent_key, &o.token_in, o.amount_in)? {
            // Past its time, or the agent that placed it is gone.
            env.storage().instance().remove(&agent_key);
            OrderClosed { id, expired: true }.publish(&env);
            return Ok(0);
        }
        env.storage().instance().remove(&agent_key);

        charge_outflow(&env, &o.token_in, o.amount_in)?;
        let this = env.current_contract_address();
        // The pool takes the payment with `transfer(vault, pool, amount_in)`.
        // The vault calls the pool itself, so it approves just that transfer
        // on its own authority: no signature, and nothing else.
        env.authorize_as_current_contract(vec![
            &env,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: o.token_in.clone(),
                    fn_name: Symbol::new(&env, "transfer"),
                    args: (this.clone(), o.pool.clone(), o.amount_in).into_val(&env),
                },
                sub_invocations: vec![&env],
            }),
        ]);
        // The pool refuses with an error below `min_out`, which undoes this whole call.
        let out = PoolClient::new(&env, &o.pool).swap(&this, &o.token_in, &o.amount_in, &o.min_out);
        OrderFilled { id, amount_out: out }.publish(&env);
        Ok(out)
    }

    /// Cancels an order. Must be authorized by the owner.
    pub fn cancel_order(env: Env, id: u64) -> Result<(), AccountError> {
        env.current_contract_address().require_auth();
        let mut list = order_list(&env);
        let index = list
            .iter()
            .position(|o| o.id == id)
            .ok_or(AccountError::UnknownOrder)? as u32;
        list.remove(index);
        env.storage().instance().set(&DataKey::Orders, &list);
        env.storage().instance().remove(&DataKey::OrderAgent(id));
        extend_instance(&env);
        OrderClosed { id, expired: false }.publish(&env);
        Ok(())
    }

    /// The open orders.
    pub fn orders(env: Env) -> Vec<LimitOrder> {
        order_list(&env)
    }
}
