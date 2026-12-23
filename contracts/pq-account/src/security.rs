//! Vault security: a waiting period for large sends, recovery by trusted
//! people (guardians), an encrypted passkey backup and code updates.
//!
//! **Waiting period (guard).** The owner sets, per token, how much may leave
//! the vault in 24 hours, and a delay. Every signature the vault checks (the
//! owner's and its agents') is charged against that allowance; anything over
//! it is refused and must be sent with `schedule_transfer` instead, which
//! only pays out after the delay and can be cancelled until then. Loosening
//! the guard (a higher allowance, a shorter delay, or turning it off) also
//! waits the delay, and the owner key cannot be replaced while a guard is on.
//! So whoever takes a device or a key can move at most one day's allowance
//! before the owner notices.
//!
//! **Recovery.** The owner names up to five guardians, which are other Kikko
//! vaults, and how many of them must agree. When enough of them approve the
//! same new key, the recovery waits its delay; then anyone can finish it.
//! Finishing replaces the owner key, cancels everything that was waiting
//! (scheduled sends, repeating payments, limit orders) and removes all
//! agents. Guardians sign with their own vaults, so recovery is post-quantum
//! too.
//!
//! **A stolen owner key.** The vault cannot tell a thief from the owner when
//! both hold the key, so the key alone must not be able to undo recovery:
//!
//! - Changing or removing guardians waits, like loosening the guard does, so
//!   the guardians have that long to act.
//! - Where two or more guardians must agree, their agreement outranks the
//!   key. From that moment until the recovery ends the vault is locked:
//!   neither the owner key nor an agent can sign anything, and scheduled
//!   sends and plans do not pay out. Only the guardians can call it off, by
//!   taking back an approval. The owner key cannot clear single approvals
//!   either, or a thief could wipe the first before the second arrives.
//! - One guardian alone never outranks the key: with a threshold of 1 the
//!   vault stays usable and the owner can cancel. That covers a lost key, not
//!   a stolen one.

use soroban_sdk::{
    auth::Context, contractclient, contractevent, contractimpl, contracttype, symbol_short,
    token::TokenClient, Address, Bytes, BytesN, ContractExecutable, Env, Map, MuxedAddress,
    TryFromVal, Vec,
};

use crate::{
    agent_ids, extend_instance, key_hash, AccountError, AgentLimit, DataKey, FactoryClient,
    PqAccount, PqAccountArgs, PqAccountClient, PUBLIC_KEY_LEN,
};

/// The guard's allowance runs over this many seconds.
pub const GUARD_PERIOD: u64 = 24 * 60 * 60;
/// Shortest and longest delay for the guard and for recovery, in seconds.
pub const MIN_DELAY: u64 = 60;
pub const MAX_DELAY: u64 = 30 * 24 * 60 * 60;
/// Most transfers waiting at once.
pub const MAX_SCHEDULED: u32 = 10;
pub const MAX_GUARDIANS: u32 = 5;
/// Largest passkey backup, in bytes.
pub const MAX_BACKUP_LEN: u32 = 256;

/// How much may leave the vault per 24 hours, and how long larger sends and
/// looser settings wait.
#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct Guard {
    /// One allowance per guarded token. An amount of 0 makes every send of it wait.
    pub limits: Vec<AgentLimit>,
    /// Seconds.
    pub delay: u64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct GuardSpend {
    pub period_start: u64,
    /// Sent per entry of `Guard::limits`, in the same order.
    pub spent: Vec<i128>,
}

/// A looser guard waiting to take effect; no limits means turning it off.
#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct GuardChange {
    pub limits: Vec<AgentLimit>,
    pub delay: u64,
    pub ready_at: u64,
}

/// What `guard()` returns. No limits (and a delay of 0) means no guard.
#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct GuardInfo {
    pub limits: Vec<AgentLimit>,
    pub delay: u64,
    pub period_start: u64,
    pub spent: Vec<i128>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct ScheduledTransfer {
    pub id: u64,
    pub token: Address,
    pub to: Address,
    pub amount: i128,
    pub ready_at: u64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct Guardians {
    pub guardians: Vec<Address>,
    pub threshold: u32,
    /// Seconds a recovery waits once enough guardians agree.
    pub delay: u64,
}

/// New guardians waiting to take effect; an empty list means recovery turns off.
#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct GuardiansChange {
    pub guardians: Vec<Address>,
    pub threshold: u32,
    pub delay: u64,
    pub ready_at: u64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct Recovery {
    pub key_hash: BytesN<32>,
    pub ready_at: u64,
}

#[contractevent(topics = ["guard_set"])]
pub struct GuardSet {
    /// False when the change waits for the delay.
    pub applied: bool,
    pub ready_at: u64,
}

#[contractevent(topics = ["guard_change_cancelled"])]
pub struct GuardChangeCancelled {}

#[contractevent(topics = ["transfer_scheduled"])]
pub struct TransferScheduled {
    #[topic]
    pub id: u64,
    pub token: Address,
    pub to: Address,
    pub amount: i128,
    pub ready_at: u64,
}

#[contractevent(topics = ["transfer_cancelled"])]
pub struct TransferCancelled {
    #[topic]
    pub id: u64,
}

#[contractevent(topics = ["transfer_executed"])]
pub struct TransferExecuted {
    #[topic]
    pub id: u64,
}

#[contractevent(topics = ["guardians_set"])]
pub struct GuardiansSet {
    pub guardians: Vec<Address>,
    pub threshold: u32,
}

#[contractevent(topics = ["guardians_change_waiting"])]
pub struct GuardiansChangeWaiting {
    pub guardians: Vec<Address>,
    pub threshold: u32,
    pub ready_at: u64,
}

#[contractevent(topics = ["guardians_change_cancelled"])]
pub struct GuardiansChangeCancelled {}

#[contractevent(topics = ["approval_withdrawn"])]
pub struct ApprovalWithdrawn {
    #[topic]
    pub guardian: Address,
}

#[contractevent(topics = ["recovery_approved"])]
pub struct RecoveryApproved {
    #[topic]
    pub guardian: Address,
    pub key_hash: BytesN<32>,
}

#[contractevent(topics = ["recovery_started"])]
pub struct RecoveryStarted {
    pub key_hash: BytesN<32>,
    pub ready_at: u64,
}

#[contractevent(topics = ["recovery_cancelled"])]
pub struct RecoveryCancelled {}

#[contractevent(topics = ["recovered"])]
pub struct Recovered {
    pub old_key_hash: BytesN<32>,
    pub new_key_hash: BytesN<32>,
}

/// The part of the factory a vault updates its code from.
#[contractclient(name = "FactoryCodeClient")]
pub trait FactoryCode {
    fn account_wasm(env: Env) -> BytesN<32>;
}

fn now(env: &Env) -> u64 {
    env.ledger().timestamp()
}

fn get<V: TryFromVal<Env, soroban_sdk::Val>>(env: &Env, key: &DataKey) -> Option<V> {
    env.storage().instance().get(key)
}

pub(crate) fn guard_of(env: &Env) -> Option<Guard> {
    get(env, &DataKey::Guard)
}

fn zeros(env: &Env, n: u32) -> Vec<i128> {
    let mut v = Vec::new(env);
    for _ in 0..n {
        v.push_back(0);
    }
    v
}

/// The allowance used so far: a finished 24 hours starts over.
fn current_spend(env: &Env, guard: &Guard) -> GuardSpend {
    let t = now(env);
    match get::<GuardSpend>(env, &DataKey::GuardSpend) {
        Some(s)
            if t < s.period_start.saturating_add(GUARD_PERIOD)
                && s.spent.len() == guard.limits.len() =>
        {
            s
        }
        _ => GuardSpend {
            period_start: t,
            spent: zeros(env, guard.limits.len()),
        },
    }
}

fn check_guard(guard: &Guard) -> Result<(), AccountError> {
    if !(MIN_DELAY..=MAX_DELAY).contains(&guard.delay)
        || guard.limits.len() > crate::MAX_AGENT_TOKENS
    {
        return Err(AccountError::InvalidGuard);
    }
    for (i, limit) in guard.limits.iter().enumerate() {
        if limit.amount < 0 {
            return Err(AccountError::InvalidGuard);
        }
        for other in guard.limits.iter().skip(i + 1) {
            if other.token == limit.token {
                return Err(AccountError::InvalidGuard);
            }
        }
    }
    Ok(())
}

/// Whether `new` is at least as strict as `old`: no shorter delay, and no
/// guarded token left out or given a larger allowance.
pub(crate) fn at_least_as_strict(new: &Option<Guard>, old: &Guard) -> bool {
    let Some(new) = new else { return false };
    if new.delay < old.delay {
        return false;
    }
    old.limits.iter().all(|o| {
        new.limits
            .iter()
            .any(|n| n.token == o.token && n.amount <= o.amount)
    })
}

/// The guard a change leads to.
fn guard_after(change: &GuardChange) -> Option<Guard> {
    if change.limits.is_empty() {
        None
    } else {
        Some(Guard {
            limits: change.limits.clone(),
            delay: change.delay,
        })
    }
}

/// Puts a guard in place. What already left in the current 24 hours stays
/// counted per token: otherwise setting the same guard again would hand out
/// a fresh allowance each time.
fn apply_guard(env: &Env, guard: Option<Guard>) {
    let storage = env.storage().instance();
    match guard {
        Some(new) => {
            let spend = guard_of(env).map(|old| {
                let so_far = current_spend(env, &old);
                let mut spent = zeros(env, new.limits.len());
                for (i, limit) in new.limits.iter().enumerate() {
                    if let Some(was) = old.limits.iter().position(|o| o.token == limit.token) {
                        spent.set(i as u32, so_far.spent.get_unchecked(was as u32));
                    }
                }
                GuardSpend {
                    period_start: so_far.period_start,
                    spent,
                }
            });
            match spend {
                Some(spend) => storage.set(&DataKey::GuardSpend, &spend),
                None => storage.remove(&DataKey::GuardSpend),
            }
            storage.set(&DataKey::Guard, &new);
        }
        None => {
            storage.remove(&DataKey::Guard);
            storage.remove(&DataKey::GuardSpend);
        }
    }
    storage.remove(&DataKey::GuardChange);
}

/// The amount a call takes out of this vault, if it is a token call that does.
fn outflow(env: &Env, this: &Address, ctx: &Context) -> Option<(Address, i128)> {
    let Context::Contract(call) = ctx else {
        return None;
    };
    // transfer(from, to, amount) and approve(from, spender, amount, expiration).
    let (from_index, amount_index) = if (call.fn_name == symbol_short!("transfer")
        && call.args.len() == 3)
        || (call.fn_name == symbol_short!("approve") && call.args.len() == 4)
    {
        (0, 2)
    } else if call.fn_name == symbol_short!("burn") && call.args.len() == 2 {
        (0, 1)
    } else {
        return None;
    };
    let from = Address::try_from_val(env, &call.args.get_unchecked(from_index)).ok()?;
    if &from != this {
        return None;
    }
    let amount = i128::try_from_val(env, &call.args.get_unchecked(amount_index)).ok()?;
    Some((call.contract.clone(), amount.max(0)))
}

/// Charges what the authorized calls take out of the vault against the
/// guard's daily allowance. Refuses the whole authorization if any guarded
/// token would go over.
pub(crate) fn charge_guard(env: &Env, contexts: &Vec<Context>) -> Result<(), AccountError> {
    let Some(guard) = guard_of(env) else {
        return Ok(());
    };
    let this = env.current_contract_address();
    let mut spend = current_spend(env, &guard);
    let mut charged = false;
    for ctx in contexts.iter() {
        #[cfg(feature = "moving")]
        if crate::moving::moves_to_successor(env, &ctx, &guard) {
            continue;
        }
        let Some((token, amount)) = outflow(env, &this, &ctx) else {
            continue;
        };
        let Some(index) = guard.limits.iter().position(|l| l.token == token) else {
            continue;
        };
        let index = index as u32;
        let spent = spend
            .spent
            .get_unchecked(index)
            .checked_add(amount)
            .ok_or(AccountError::GuardLimitExceeded)?;
        if spent > guard.limits.get_unchecked(index).amount {
            return Err(AccountError::GuardLimitExceeded);
        }
        spend.spent.set(index, spent);
        charged = true;
    }
    if charged {
        env.storage().instance().set(&DataKey::GuardSpend, &spend);
    }
    Ok(())
}

/// Charges one payment the vault makes on its own (a repeating payment, a
/// filled order) against the guard's daily allowance.
pub(crate) fn charge_outflow(env: &Env, token: &Address, amount: i128) -> Result<(), AccountError> {
    let Some(guard) = guard_of(env) else {
        return Ok(());
    };
    let Some(index) = guard.limits.iter().position(|l| &l.token == token) else {
        return Ok(());
    };
    let index = index as u32;
    let mut spend = current_spend(env, &guard);
    let spent = spend
        .spent
        .get_unchecked(index)
        .checked_add(amount.max(0))
        .ok_or(AccountError::GuardLimitExceeded)?;
    if spent > guard.limits.get_unchecked(index).amount {
        return Err(AccountError::GuardLimitExceeded);
    }
    spend.spent.set(index, spent);
    env.storage().instance().set(&DataKey::GuardSpend, &spend);
    Ok(())
}

fn scheduled_list(env: &Env) -> Vec<ScheduledTransfer> {
    get(env, &DataKey::Scheduled).unwrap_or(Vec::new(env))
}

fn votes(env: &Env) -> Map<Address, BytesN<32>> {
    get(env, &DataKey::Votes).unwrap_or(Map::new(env))
}

fn count_votes(
    guardians: &Guardians,
    votes: &Map<Address, BytesN<32>>,
    key_hash: &BytesN<32>,
) -> u32 {
    guardians
        .guardians
        .iter()
        .filter(|g| votes.get(g.clone()).as_ref() == Some(key_hash))
        .count() as u32
}

/// Fewest guardians whose agreement outranks the owner key.
pub const OUTRANKING_THRESHOLD: u32 = 2;

/// Fails while a recovery that outranks the owner key is under way: two or
/// more guardians were needed, and enough still agree.
pub(crate) fn check_not_locked(env: &Env) -> Result<(), AccountError> {
    let Some(pending) = get::<Recovery>(env, &DataKey::Recovery) else {
        return Ok(());
    };
    let Some(guardians) = get::<Guardians>(env, &DataKey::Guardians) else {
        return Ok(());
    };
    if guardians.threshold >= OUTRANKING_THRESHOLD
        && count_votes(&guardians, &votes(env), &pending.key_hash) >= guardians.threshold
    {
        return Err(AccountError::RecoveryUnderWay);
    }
    Ok(())
}

/// Puts new guardians in place and clears any approvals so far.
fn apply_guardians(env: &Env, guardians: Vec<Address>, threshold: u32, delay: u64) {
    let storage = env.storage().instance();
    if guardians.is_empty() {
        storage.remove(&DataKey::Guardians);
    } else {
        storage.set(
            &DataKey::Guardians,
            &Guardians {
                guardians: guardians.clone(),
                threshold,
                delay,
            },
        );
    }
    storage.remove(&DataKey::GuardiansChange);
    clear_recovery(env);
    GuardiansSet {
        guardians,
        threshold,
    }
    .publish(env);
}

/// Stores the votes, and drops a waiting recovery they no longer carry, so
/// that agreeing on it again starts a new wait.
fn set_votes(env: &Env, guardians: &Guardians, votes: &Map<Address, BytesN<32>>) {
    let storage = env.storage().instance();
    storage.set(&DataKey::Votes, votes);
    if let Some(pending) = get::<Recovery>(env, &DataKey::Recovery) {
        if count_votes(guardians, votes, &pending.key_hash) < guardians.threshold {
            storage.remove(&DataKey::Recovery);
        }
    }
}

fn clear_recovery(env: &Env) {
    let storage = env.storage().instance();
    storage.remove(&DataKey::Votes);
    storage.remove(&DataKey::Recovery);
}

#[contractimpl]
impl PqAccount {
    // ------------------------------------------------------------- guard

    /// Sets the daily allowance and delay, or turns the guard off when
    /// `limits` is empty. Must be authorized by the owner. A stricter guard
    /// (or the first one) applies at once; a looser one, or turning it off,
    /// waits for the current delay. Returns whether it applied at once.
    pub fn set_guard(env: Env, limits: Vec<AgentLimit>, delay: u64) -> Result<bool, AccountError> {
        env.current_contract_address().require_auth();
        let new = if limits.is_empty() {
            None
        } else {
            let g = Guard { limits, delay };
            check_guard(&g)?;
            Some(g)
        };
        extend_instance(&env);
        match guard_of(&env) {
            Some(old) if !at_least_as_strict(&new, &old) => {
                let ready_at = now(&env) + old.delay;
                let (limits, delay) = match new {
                    Some(g) => (g.limits, g.delay),
                    None => (Vec::new(&env), 0),
                };
                env.storage().instance().set(
                    &DataKey::GuardChange,
                    &GuardChange {
                        limits,
                        delay,
                        ready_at,
                    },
                );
                GuardSet {
                    applied: false,
                    ready_at,
                }
                .publish(&env);
                Ok(false)
            }
            None if new.is_none() => Err(AccountError::NoGuard),
            _ => {
                apply_guard(&env, new);
                GuardSet {
                    applied: true,
                    ready_at: now(&env),
                }
                .publish(&env);
                Ok(true)
            }
        }
    }

    /// Applies a looser guard once its delay is over. Anyone may call this.
    pub fn finish_guard_change(env: Env) -> Result<(), AccountError> {
        check_not_locked(&env)?;
        let change: GuardChange =
            get(&env, &DataKey::GuardChange).ok_or(AccountError::NoGuardChange)?;
        if now(&env) < change.ready_at {
            return Err(AccountError::NotReady);
        }
        apply_guard(&env, guard_after(&change));
        extend_instance(&env);
        GuardSet {
            applied: true,
            ready_at: change.ready_at,
        }
        .publish(&env);
        Ok(())
    }

    /// Drops a waiting guard change. Must be authorized by the owner.
    pub fn cancel_guard_change(env: Env) -> Result<(), AccountError> {
        env.current_contract_address().require_auth();
        if !env.storage().instance().has(&DataKey::GuardChange) {
            return Err(AccountError::NoGuardChange);
        }
        env.storage().instance().remove(&DataKey::GuardChange);
        extend_instance(&env);
        GuardChangeCancelled {}.publish(&env);
        Ok(())
    }

    /// The guard and what it has let out in the current 24 hours.
    pub fn guard(env: Env) -> GuardInfo {
        match guard_of(&env) {
            Some(g) => {
                let spend = current_spend(&env, &g);
                GuardInfo {
                    limits: g.limits,
                    delay: g.delay,
                    period_start: spend.period_start,
                    spent: spend.spent,
                }
            }
            None => GuardInfo {
                limits: Vec::new(&env),
                delay: 0,
                period_start: 0,
                spent: Vec::new(&env),
            },
        }
    }

    /// A looser guard waiting to take effect, if any.
    pub fn guard_change(env: Env) -> Option<GuardChange> {
        get(&env, &DataKey::GuardChange)
    }

    // ------------------------------------------------- scheduled transfers

    /// Sends `amount` of `token` to `to` after the guard's delay, unless it
    /// is cancelled first. Must be authorized by the owner. Returns its id.
    pub fn schedule_transfer(
        env: Env,
        token: Address,
        to: Address,
        amount: i128,
    ) -> Result<u64, AccountError> {
        let this = env.current_contract_address();
        this.require_auth();
        let guard = guard_of(&env).ok_or(AccountError::NoGuard)?;
        if amount <= 0 || to == this {
            return Err(AccountError::InvalidTransfer);
        }
        let mut list = scheduled_list(&env);
        if list.len() >= MAX_SCHEDULED {
            return Err(AccountError::TooManyScheduled);
        }
        let id: u64 = get(&env, &DataKey::NextTransfer).unwrap_or(1);
        let ready_at = now(&env) + guard.delay;
        list.push_back(ScheduledTransfer {
            id,
            token: token.clone(),
            to: to.clone(),
            amount,
            ready_at,
        });
        let storage = env.storage().instance();
        storage.set(&DataKey::Scheduled, &list);
        storage.set(&DataKey::NextTransfer, &(id + 1));
        extend_instance(&env);
        TransferScheduled {
            id,
            token,
            to,
            amount,
            ready_at,
        }
        .publish(&env);
        Ok(id)
    }

    /// Pays out a scheduled transfer once its delay is over. Anyone may call this.
    pub fn execute_transfer(env: Env, id: u64) -> Result<(), AccountError> {
        check_not_locked(&env)?;
        let mut list = scheduled_list(&env);
        let index = list
            .iter()
            .position(|t| t.id == id)
            .ok_or(AccountError::UnknownTransfer)? as u32;
        let t = list.get_unchecked(index);
        if now(&env) < t.ready_at {
            return Err(AccountError::NotReady);
        }
        list.remove(index);
        env.storage().instance().set(&DataKey::Scheduled, &list);
        extend_instance(&env);
        // The vault calls the token itself, so this needs no signature: it was
        // authorized when it was scheduled.
        TokenClient::new(&env, &t.token).transfer(
            &env.current_contract_address(),
            MuxedAddress::from(t.to.clone()),
            &t.amount,
        );
        TransferExecuted { id }.publish(&env);
        Ok(())
    }

    /// Cancels a scheduled transfer. Must be authorized by the owner.
    pub fn cancel_transfer(env: Env, id: u64) -> Result<(), AccountError> {
        env.current_contract_address().require_auth();
        let mut list = scheduled_list(&env);
        let index = list
            .iter()
            .position(|t| t.id == id)
            .ok_or(AccountError::UnknownTransfer)? as u32;
        list.remove(index);
        env.storage().instance().set(&DataKey::Scheduled, &list);
        extend_instance(&env);
        TransferCancelled { id }.publish(&env);
        Ok(())
    }

    /// Transfers waiting to be paid out.
    pub fn scheduled(env: Env) -> Vec<ScheduledTransfer> {
        scheduled_list(&env)
    }

    // ------------------------------------------------------------ recovery

    /// Names the guardians (other Kikko vaults), how many must agree and
    /// how long a recovery waits. An empty list turns recovery off. Must be
    /// authorized by the owner.
    ///
    /// The first guardians of a vault without a guard apply at once. Any
    /// other change waits the longer of the current recovery delay and the
    /// guard's, so whoever took the key can neither drop the guardians nor
    /// name their own before anyone notices. Returns whether it applied at
    /// once; clears any approvals when it applies.
    pub fn set_guardians(
        env: Env,
        guardians: Vec<Address>,
        threshold: u32,
        delay: u64,
    ) -> Result<bool, AccountError> {
        let this = env.current_contract_address();
        this.require_auth();
        check_not_locked(&env)?;
        if !guardians.is_empty() {
            if guardians.len() > MAX_GUARDIANS
                || threshold == 0
                || threshold > guardians.len()
                || !(MIN_DELAY..=MAX_DELAY).contains(&delay)
            {
                return Err(AccountError::InvalidGuardians);
            }
            for (i, g) in guardians.iter().enumerate() {
                if g == this || guardians.iter().skip(i + 1).any(|o| o == g) {
                    return Err(AccountError::InvalidGuardians);
                }
            }
        }
        extend_instance(&env);
        let current: Option<Guardians> = get(&env, &DataKey::Guardians);
        let wait = current
            .map(|g| g.delay)
            .max(guard_of(&env).map(|g| g.delay));
        let Some(wait) = wait else {
            apply_guardians(&env, guardians, threshold, delay);
            return Ok(true);
        };
        let ready_at = now(&env) + wait;
        env.storage().instance().set(
            &DataKey::GuardiansChange,
            &GuardiansChange {
                guardians: guardians.clone(),
                threshold,
                delay,
                ready_at,
            },
        );
        GuardiansChangeWaiting {
            guardians,
            threshold,
            ready_at,
        }
        .publish(&env);
        Ok(false)
    }

    /// Puts waiting guardians in place once their delay is over. Not while a
    /// recovery that outranks the owner key is under way. Anyone may call this.
    pub fn finish_guardians_change(env: Env) -> Result<(), AccountError> {
        check_not_locked(&env)?;
        let change: GuardiansChange =
            get(&env, &DataKey::GuardiansChange).ok_or(AccountError::NoGuardiansChange)?;
        if now(&env) < change.ready_at {
            return Err(AccountError::NotReady);
        }
        apply_guardians(&env, change.guardians, change.threshold, change.delay);
        extend_instance(&env);
        Ok(())
    }

    /// Drops a waiting change of guardians. Must be authorized by the owner.
    pub fn cancel_guardians_change(env: Env) -> Result<(), AccountError> {
        env.current_contract_address().require_auth();
        if !env.storage().instance().has(&DataKey::GuardiansChange) {
            return Err(AccountError::NoGuardiansChange);
        }
        env.storage().instance().remove(&DataKey::GuardiansChange);
        extend_instance(&env);
        GuardiansChangeCancelled {}.publish(&env);
        Ok(())
    }

    /// New guardians waiting to take effect, if any.
    pub fn guardians_change(env: Env) -> Option<GuardiansChange> {
        get(&env, &DataKey::GuardiansChange)
    }

    /// A guardian approves handing the vault to the key with this hash. Once
    /// enough guardians approve the same key, the recovery starts its wait,
    /// and if two or more were needed, the vault locks until it ends.
    pub fn approve_recovery(
        env: Env,
        guardian: Address,
        key_hash: BytesN<32>,
    ) -> Result<(), AccountError> {
        guardian.require_auth();
        let guardians: Guardians =
            get(&env, &DataKey::Guardians).ok_or(AccountError::NotAGuardian)?;
        if !guardians.guardians.contains(&guardian) {
            return Err(AccountError::NotAGuardian);
        }
        if key_hash == crate::key_hash(&env, &Self::public_key(env.clone())) {
            return Err(AccountError::SameKey);
        }
        let mut votes = votes(&env);
        votes.set(guardian.clone(), key_hash.clone());
        set_votes(&env, &guardians, &votes);
        RecoveryApproved {
            guardian,
            key_hash: key_hash.clone(),
        }
        .publish(&env);

        if count_votes(&guardians, &votes, &key_hash) >= guardians.threshold {
            let pending: Option<Recovery> = get(&env, &DataKey::Recovery);
            if pending.map(|r| r.key_hash != key_hash).unwrap_or(true) {
                // One guardian: never quicker than the guard, so the owner has
                // time to cancel. More: the vault is locked meanwhile, and a
                // thief must not be able to stretch the wait by raising the
                // guard's delay, so only the guardians' own delay counts.
                let wait = match guard_of(&env) {
                    Some(g) if guardians.threshold < OUTRANKING_THRESHOLD => {
                        g.delay.max(guardians.delay)
                    }
                    _ => guardians.delay,
                };
                let ready_at = now(&env) + wait;
                env.storage().instance().set(
                    &DataKey::Recovery,
                    &Recovery {
                        key_hash: key_hash.clone(),
                        ready_at,
                    },
                );
                RecoveryStarted { key_hash, ready_at }.publish(&env);
            }
        }
        extend_instance(&env);
        Ok(())
    }

    /// A guardian takes back their approval. If too few are left for the
    /// recovery that was waiting, it is off and the vault unlocks.
    pub fn withdraw_approval(env: Env, guardian: Address) -> Result<(), AccountError> {
        guardian.require_auth();
        let guardians: Guardians =
            get(&env, &DataKey::Guardians).ok_or(AccountError::NotAGuardian)?;
        let mut votes = votes(&env);
        if !votes.contains_key(guardian.clone()) {
            return Err(AccountError::NotAGuardian);
        }
        votes.remove(guardian.clone());
        set_votes(&env, &guardians, &votes);
        extend_instance(&env);
        ApprovalWithdrawn { guardian }.publish(&env);
        Ok(())
    }

    /// Hands the vault to the new key once the recovery's wait is over and
    /// enough guardians still approve it. Anyone may call this. Cancels all
    /// scheduled transfers, guard changes, repeating payments and limit
    /// orders, and removes all agents.
    pub fn finish_recovery(
        env: Env,
        new_public_key: BytesN<PUBLIC_KEY_LEN>,
    ) -> Result<(), AccountError> {
        let pending: Recovery = get(&env, &DataKey::Recovery).ok_or(AccountError::NoRecovery)?;
        if now(&env) < pending.ready_at {
            return Err(AccountError::NotReady);
        }
        let new_key_hash = key_hash(&env, &new_public_key);
        if new_key_hash != pending.key_hash {
            return Err(AccountError::WrongRecoveryKey);
        }
        let guardians: Guardians =
            get(&env, &DataKey::Guardians).ok_or(AccountError::NoRecovery)?;
        if count_votes(&guardians, &votes(&env), &new_key_hash) < guardians.threshold {
            return Err(AccountError::NotEnoughApprovals);
        }

        let this = env.current_contract_address();
        let old_key_hash = key_hash(&env, &Self::public_key(env.clone()));
        let storage = env.storage().instance();
        storage.set(&DataKey::Owner, &new_public_key);
        storage.remove(&DataKey::Scheduled);
        storage.remove(&DataKey::GuardChange);
        storage.remove(&DataKey::GuardiansChange);
        storage.remove(&DataKey::Backup);
        clear_recovery(&env);
        crate::plans::clear_plans(&env);
        for id in agent_ids(&env).iter() {
            env.storage()
                .persistent()
                .remove(&DataKey::Agent(id.clone()));
            env.storage().persistent().remove(&DataKey::AgentSpend(id));
        }
        storage.remove(&DataKey::Agents);
        extend_instance(&env);

        FactoryClient::new(&env, &Self::factory(env.clone())).reindex(
            &this,
            &old_key_hash,
            &new_key_hash,
        );
        Recovered {
            old_key_hash,
            new_key_hash,
        }
        .publish(&env);
        Ok(())
    }

    /// Stops a recovery one guardian alone could start, and clears the
    /// approvals. Must be authorized by the owner. Where two or more guardians
    /// must agree, only they can take back what they approved.
    pub fn cancel_recovery(env: Env) -> Result<(), AccountError> {
        env.current_contract_address().require_auth();
        check_not_locked(&env)?;
        if get::<Guardians>(&env, &DataKey::Guardians)
            .is_some_and(|g| g.threshold >= OUTRANKING_THRESHOLD)
        {
            return Err(AccountError::OnlyGuardiansCancel);
        }
        clear_recovery(&env);
        extend_instance(&env);
        RecoveryCancelled {}.publish(&env);
        Ok(())
    }

    /// The guardians, if any.
    pub fn guardians(env: Env) -> Option<Guardians> {
        get(&env, &DataKey::Guardians)
    }

    /// Which key each guardian has approved so far.
    pub fn recovery_votes(env: Env) -> Map<Address, BytesN<32>> {
        votes(&env)
    }

    /// The recovery waiting to be finished, if any.
    pub fn recovery(env: Env) -> Option<Recovery> {
        get(&env, &DataKey::Recovery)
    }

    // ------------------------------------------------------ backup & code

    /// Stores the recovery phrase encrypted with the owner's passkey, so it
    /// can be restored on a new device with the passkey alone. Empty removes
    /// it. Must be authorized by the owner.
    pub fn set_backup(env: Env, data: Bytes) -> Result<(), AccountError> {
        env.current_contract_address().require_auth();
        if data.len() > MAX_BACKUP_LEN {
            return Err(AccountError::BackupTooLarge);
        }
        if data.is_empty() {
            env.storage().instance().remove(&DataKey::Backup);
        } else {
            env.storage().instance().set(&DataKey::Backup, &data);
        }
        extend_instance(&env);
        Ok(())
    }

    /// The passkey-encrypted backup, if the owner stored one.
    pub fn backup(env: Env) -> Option<Bytes> {
        get(&env, &DataKey::Backup)
    }

    /// Moves the vault to the account code with hash `wasm_hash`. The owner's
    /// signature covers that hash, so it approves one exact version, and the
    /// factory must be offering it: neither the owner's key nor the factory's
    /// admin can change a vault's code alone. Must be authorized by the owner.
    pub fn upgrade(env: Env, wasm_hash: BytesN<32>) -> Result<(), AccountError> {
        env.current_contract_address().require_auth();
        let offered = FactoryCodeClient::new(&env, &Self::factory(env.clone())).account_wasm();
        if wasm_hash != offered {
            return Err(AccountError::CodeNotOffered);
        }
        extend_instance(&env);
        env.deployer()
            .update_current_contract(ContractExecutable::Wasm(wasm_hash));
        Ok(())
    }
}
