//! Kikko vault account.
//!
//! A Soroban account contract owned by a single ML-DSA-65 (FIPS 204) public
//! key. There is no Ed25519 key behind it: every `require_auth` on this
//! address is checked in `__check_auth` with the ML-DSA host function added
//! in protocol 30 (CAP-0087).
//!
//! The owner key can be rotated. Each account is created by the Kikko factory,
//! which keeps a `sha256(public key) -> account` index so a wallet can find
//! its account again from the recovery phrase alone. Rotation updates that
//! index.
//!
//! The owner can also hand out agent keys: separate ML-DSA keys that may only
//! make token transfers, only of allowed tokens, within a spending limit per
//! period, optionally only to listed recipients, and only until they expire.
//!
//! The `security` module adds a waiting period for large sends, recovery by
//! guardians, a passkey backup and code updates. The `plans` module adds
//! repeating payments and swap limit orders that run without the owner.
#![no_std]

mod plans;
mod security;
pub use plans::*;
pub use security::*;

soroban_sdk::contractmeta!(key = "Description", val = "Kikko vault: an account that only moves funds with an ML-DSA-65 signature");

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    crypto::Hash,
    symbol_short, Address, Bytes, BytesN, Env, MuxedAddress, TryFromVal, Val, Vec,
};

/// Size in bytes of an encoded ML-DSA-65 public key.
pub const PUBLIC_KEY_LEN: usize = 1952;
/// Size in bytes of an encoded ML-DSA-65 signature.
pub const SIGNATURE_LEN: usize = 3309;

/// FIPS 204 context string the owner signs with. It binds signatures to this
/// account type: a signature made for anything else does not verify here.
pub const CONTEXT: &[u8] = b"kikko:auth:v1";
/// FIPS 204 context string agent keys sign with.
pub const AGENT_CONTEXT: &[u8] = b"kikko:agent:v1";

/// Most agents one vault can have at a time.
pub const MAX_AGENTS: u32 = 10;
/// Most tokens and recipients in one agent policy.
pub const MAX_AGENT_TOKENS: u32 = 4;
pub const MAX_AGENT_RECIPIENTS: u32 = 10;
/// Longest an agent key can live: the network's maximum entry lifetime.
pub const MAX_AGENT_LIFETIME: u32 = 3_110_400;

// Storage is kept alive for roughly 30 days and topped up whenever the
// account (or an agent) is used.
const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 7 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;

#[derive(Clone)]
#[contracttype]
pub enum DataKey {
    Owner,
    Factory,
    /// Ids (`sha256(public key)`) of the active agents.
    Agents,
    /// An agent's policy.
    Agent(BytesN<32>),
    /// An agent's spending in its current period.
    AgentSpend(BytesN<32>),
    Guard,
    GuardSpend,
    GuardChange,
    Scheduled,
    NextTransfer,
    Guardians,
    Votes,
    Recovery,
    Backup,
    Recurring,
    NextRecurring,
    Orders,
    NextOrder,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum AccountError {
    SameKey = 1,
    // Agent errors start at 101 so they cannot be mistaken for token errors.
    BadSignature = 101,
    UnknownAgent = 102,
    AgentExpired = 103,
    AgentLimitExceeded = 104,
    AgentActionNotAllowed = 105,
    AgentTokenNotAllowed = 106,
    AgentRecipientNotAllowed = 107,
    InvalidAgentPolicy = 108,
    AgentExists = 109,
    TooManyAgents = 110,
    AgentIsOwner = 111,
    // Security errors.
    GuardLimitExceeded = 112,
    InvalidGuard = 113,
    NoGuard = 114,
    NotReady = 115,
    UnknownTransfer = 116,
    InvalidTransfer = 117,
    TooManyScheduled = 118,
    TurnOffGuardFirst = 119,
    NoGuardChange = 120,
    InvalidGuardians = 121,
    NotAGuardian = 122,
    NoRecovery = 123,
    WrongRecoveryKey = 124,
    NotEnoughApprovals = 125,
    BackupTooLarge = 126,
    // Repeating payments and limit orders.
    InvalidRecurring = 127,
    TooManyRecurring = 128,
    UnknownRecurring = 129,
    InvalidOrder = 130,
    TooManyOrders = 131,
    UnknownOrder = 132,
}

/// How much of one token an agent may send per period.
#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct AgentLimit {
    pub token: Address,
    pub amount: i128,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct AgentPolicy {
    pub public_key: BytesN<PUBLIC_KEY_LEN>,
    pub limits: Vec<AgentLimit>,
    /// Allowed recipients; empty means any.
    pub recipients: Vec<Address>,
    /// Length of a spending period in ledgers (about 5 s each).
    pub period_ledgers: u32,
    /// Last ledger the agent can sign in.
    pub expires_ledger: u32,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct AgentSpend {
    pub period_start: u32,
    /// Spent per entry of `AgentPolicy::limits`, in the same order.
    pub spent: Vec<i128>,
}

/// What `agent()` returns: the policy without the key, plus current spending.
#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct AgentInfo {
    pub id: BytesN<32>,
    pub limits: Vec<AgentLimit>,
    pub recipients: Vec<Address>,
    pub period_ledgers: u32,
    pub expires_ledger: u32,
    pub period_start: u32,
    pub spent: Vec<i128>,
}

/// The signature an agent attaches instead of the owner's.
#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct AgentSignature {
    pub agent: BytesN<32>,
    pub signature: BytesN<SIGNATURE_LEN>,
}

#[contractevent(topics = ["key_rotated"])]
pub struct KeyRotated {
    pub old_key_hash: BytesN<32>,
    pub new_key_hash: BytesN<32>,
}

#[contractevent(topics = ["agent_added"])]
pub struct AgentAdded {
    #[topic]
    pub agent: BytesN<32>,
    pub expires_ledger: u32,
}

#[contractevent(topics = ["agent_revoked"])]
pub struct AgentRevoked {
    #[topic]
    pub agent: BytesN<32>,
}

/// The part of the factory the account calls back into.
#[contractclient(name = "FactoryClient")]
pub trait FactoryInterface {
    fn reindex(env: Env, account: Address, old_key_hash: BytesN<32>, new_key_hash: BytesN<32>);
}

#[contract]
pub struct PqAccount;

pub fn key_hash(env: &Env, public_key: &BytesN<PUBLIC_KEY_LEN>) -> BytesN<32> {
    let bytes: Bytes = public_key.clone().into();
    env.crypto().sha256(&bytes).to_bytes()
}

pub(crate) fn extend_instance(env: &Env) {
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn extend_persistent(env: &Env, key: &DataKey) {
    env.storage().persistent().extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

pub(crate) fn agent_ids(env: &Env) -> Vec<BytesN<32>> {
    env.storage().instance().get(&DataKey::Agents).unwrap_or(Vec::new(env))
}

fn zeros(env: &Env, n: u32) -> Vec<i128> {
    let mut v = Vec::new(env);
    for _ in 0..n {
        v.push_back(0);
    }
    v
}

/// The spending record as it stands now: a finished period starts over.
fn current_spend(env: &Env, policy: &AgentPolicy, stored: Option<AgentSpend>) -> AgentSpend {
    let now = env.ledger().sequence();
    match stored {
        Some(s) if now < s.period_start.saturating_add(policy.period_ledgers) => s,
        _ => AgentSpend {
            period_start: now,
            spent: zeros(env, policy.limits.len()),
        },
    }
}

#[contractimpl]
impl PqAccount {
    pub fn __constructor(env: Env, factory: Address, public_key: BytesN<PUBLIC_KEY_LEN>) {
        env.storage().instance().set(&DataKey::Factory, &factory);
        env.storage().instance().set(&DataKey::Owner, &public_key);
        extend_instance(&env);
    }

    /// The ML-DSA-65 public key that currently owns the account.
    pub fn public_key(env: Env) -> BytesN<PUBLIC_KEY_LEN> {
        env.storage().instance().get(&DataKey::Owner).unwrap()
    }

    /// The factory that created this account.
    pub fn factory(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Factory).unwrap()
    }

    /// Replaces the owner key. Must be authorized by the current key. Not
    /// while a guard is on: turning it off waits its delay, so a stolen key
    /// cannot lock the owner out at once.
    pub fn rotate_key(env: Env, new_public_key: BytesN<PUBLIC_KEY_LEN>) -> Result<(), AccountError> {
        let this = env.current_contract_address();
        this.require_auth();
        if security::guard_of(&env).is_some() {
            return Err(AccountError::TurnOffGuardFirst);
        }

        let old_public_key = Self::public_key(env.clone());
        if old_public_key == new_public_key {
            return Err(AccountError::SameKey);
        }
        let old_key_hash = key_hash(&env, &old_public_key);
        let new_key_hash = key_hash(&env, &new_public_key);
        if env.storage().persistent().has(&DataKey::Agent(new_key_hash.clone())) {
            return Err(AccountError::AgentIsOwner);
        }

        env.storage().instance().set(&DataKey::Owner, &new_public_key);
        // The passkey backup holds the old phrase.
        env.storage().instance().remove(&DataKey::Backup);
        extend_instance(&env);

        FactoryClient::new(&env, &Self::factory(env.clone())).reindex(
            &this,
            &old_key_hash,
            &new_key_hash,
        );

        KeyRotated {
            old_key_hash,
            new_key_hash,
        }
        .publish(&env);
        Ok(())
    }

    /// Gives an agent key limited spending rights. Must be authorized by the
    /// owner. Returns the agent id, `sha256(public_key)`.
    pub fn add_agent(
        env: Env,
        public_key: BytesN<PUBLIC_KEY_LEN>,
        limits: Vec<AgentLimit>,
        recipients: Vec<Address>,
        period_ledgers: u32,
        expires_ledger: u32,
    ) -> Result<BytesN<32>, AccountError> {
        env.current_contract_address().require_auth();

        let now = env.ledger().sequence();
        if limits.is_empty()
            || limits.len() > MAX_AGENT_TOKENS
            || recipients.len() > MAX_AGENT_RECIPIENTS
            || period_ledgers == 0
            || expires_ledger <= now
            || expires_ledger - now > MAX_AGENT_LIFETIME
        {
            return Err(AccountError::InvalidAgentPolicy);
        }
        for (i, limit) in limits.iter().enumerate() {
            if limit.amount <= 0 {
                return Err(AccountError::InvalidAgentPolicy);
            }
            for other in limits.iter().skip(i + 1) {
                if other.token == limit.token {
                    return Err(AccountError::InvalidAgentPolicy);
                }
            }
        }
        if public_key == Self::public_key(env.clone()) {
            return Err(AccountError::AgentIsOwner);
        }

        let id = key_hash(&env, &public_key);
        let mut ids = agent_ids(&env);
        if ids.contains(&id) {
            return Err(AccountError::AgentExists);
        }
        if ids.len() >= MAX_AGENTS {
            return Err(AccountError::TooManyAgents);
        }

        let key = DataKey::Agent(id.clone());
        env.storage().persistent().set(
            &key,
            &AgentPolicy {
                public_key,
                limits,
                recipients,
                period_ledgers,
                expires_ledger,
            },
        );
        extend_persistent(&env, &key);
        ids.push_back(id.clone());
        env.storage().instance().set(&DataKey::Agents, &ids);
        extend_instance(&env);

        AgentAdded {
            agent: id.clone(),
            expires_ledger,
        }
        .publish(&env);
        Ok(id)
    }

    /// Removes an agent key. Must be authorized by the owner.
    pub fn revoke_agent(env: Env, agent: BytesN<32>) -> Result<(), AccountError> {
        env.current_contract_address().require_auth();
        let mut ids = agent_ids(&env);
        let index = ids.first_index_of(&agent).ok_or(AccountError::UnknownAgent)?;
        ids.remove(index);
        env.storage().instance().set(&DataKey::Agents, &ids);
        env.storage().persistent().remove(&DataKey::Agent(agent.clone()));
        env.storage().persistent().remove(&DataKey::AgentSpend(agent.clone()));
        extend_instance(&env);
        AgentRevoked { agent }.publish(&env);
        Ok(())
    }

    /// Ids of the active agents.
    pub fn agents(env: Env) -> Vec<BytesN<32>> {
        agent_ids(&env)
    }

    /// An agent's policy and what it has spent in the current period.
    pub fn agent(env: Env, agent: BytesN<32>) -> Option<AgentInfo> {
        let policy: AgentPolicy = env.storage().persistent().get(&DataKey::Agent(agent.clone()))?;
        let spend = current_spend(
            &env,
            &policy,
            env.storage().persistent().get(&DataKey::AgentSpend(agent.clone())),
        );
        Some(AgentInfo {
            id: agent,
            limits: policy.limits,
            recipients: policy.recipients,
            period_ledgers: policy.period_ledgers,
            expires_ledger: policy.expires_ledger,
            period_start: spend.period_start,
            spent: spend.spent,
        })
    }
}

impl PqAccount {
    fn check_owner(
        env: &Env,
        payload: Hash<32>,
        signature: BytesN<SIGNATURE_LEN>,
    ) -> Result<(), AccountError> {
        let public_key: BytesN<PUBLIC_KEY_LEN> =
            env.storage().instance().get(&DataKey::Owner).unwrap();
        let context = Bytes::from_slice(env, CONTEXT);
        // Traps (and so fails the authorization) if the signature is wrong.
        env.crypto()
            .ml_dsa_65_verify(&public_key, &payload.into(), &signature, &context);
        Ok(())
    }

    fn check_agent(
        env: &Env,
        payload: Hash<32>,
        signature: AgentSignature,
        contexts: Vec<Context>,
    ) -> Result<(), AccountError> {
        let policy_key = DataKey::Agent(signature.agent.clone());
        let policy: AgentPolicy = env
            .storage()
            .persistent()
            .get(&policy_key)
            .ok_or(AccountError::UnknownAgent)?;
        if env.ledger().sequence() > policy.expires_ledger {
            return Err(AccountError::AgentExpired);
        }
        let context = Bytes::from_slice(env, AGENT_CONTEXT);
        env.crypto().ml_dsa_65_verify(
            &policy.public_key,
            &payload.into(),
            &signature.signature,
            &context,
        );

        let spend_key = DataKey::AgentSpend(signature.agent.clone());
        let mut spend = current_spend(env, &policy, env.storage().persistent().get(&spend_key));
        let this = env.current_contract_address();

        for ctx in contexts.iter() {
            // Agents may only call `transfer(from = this vault, to, amount)`
            // on a token their policy lists. Nothing else: no key changes,
            // no new agents, no other contract calls.
            let call = match ctx {
                Context::Contract(call) => call,
                _ => return Err(AccountError::AgentActionNotAllowed),
            };
            if call.fn_name != symbol_short!("transfer") || call.args.len() != 3 {
                return Err(AccountError::AgentActionNotAllowed);
            }
            let index = policy
                .limits
                .iter()
                .position(|l| l.token == call.contract)
                .ok_or(AccountError::AgentTokenNotAllowed)? as u32;

            let from = Address::try_from_val(env, &call.args.get_unchecked(0))
                .map_err(|_| AccountError::AgentActionNotAllowed)?;
            let to = MuxedAddress::try_from_val(env, &call.args.get_unchecked(1))
                .map_err(|_| AccountError::AgentActionNotAllowed)?
                .address();
            let amount = i128::try_from_val(env, &call.args.get_unchecked(2))
                .map_err(|_| AccountError::AgentActionNotAllowed)?;
            if from != this || amount <= 0 {
                return Err(AccountError::AgentActionNotAllowed);
            }
            if !policy.recipients.is_empty() && !policy.recipients.contains(&to) {
                return Err(AccountError::AgentRecipientNotAllowed);
            }

            let spent = spend
                .spent
                .get_unchecked(index)
                .checked_add(amount)
                .ok_or(AccountError::AgentLimitExceeded)?;
            if spent > policy.limits.get_unchecked(index).amount {
                return Err(AccountError::AgentLimitExceeded);
            }
            spend.spent.set(index, spent);
        }

        env.storage().persistent().set(&spend_key, &spend);
        extend_persistent(env, &spend_key);
        extend_persistent(env, &policy_key);
        Ok(())
    }
}

#[contractimpl]
impl CustomAccountInterface for PqAccount {
    /// Either the owner's raw ML-DSA-65 signature (`BytesN<3309>`), or an
    /// `AgentSignature`.
    type Signature = Val;
    type Error = AccountError;

    // Signatures are pure (not pre-hashed) ML-DSA-65 over the raw 32-byte
    // `signature_payload`: with `CONTEXT` for the owner, `AGENT_CONTEXT` for
    // agents. The host traps if one does not verify, which fails the
    // authorization.
    #[allow(non_snake_case)]
    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signature: Val,
        auth_contexts: Vec<Context>,
    ) -> Result<(), AccountError> {
        if let Ok(owner) = BytesN::<SIGNATURE_LEN>::try_from_val(&env, &signature) {
            Self::check_owner(&env, signature_payload, owner)?;
        } else if let Ok(agent) = AgentSignature::try_from_val(&env, &signature) {
            Self::check_agent(&env, signature_payload, agent, auth_contexts.clone())?;
        } else {
            return Err(AccountError::BadSignature);
        }
        // Owner and agents alike stay within the guard's daily allowance.
        security::charge_guard(&env, &auth_contexts)?;
        extend_instance(&env);
        Ok(())
    }
}

#[cfg(test)]
mod test;
#[cfg(test)]
mod security_test;
#[cfg(test)]
mod plans_test;
