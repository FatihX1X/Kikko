//! Kikko treasury.
//!
//! A Soroban account contract controlled by M ML-DSA-65 (FIPS 204) keys, of
//! which any N must approve. Every approval is its own post-quantum
//! signature over the same authorization payload; there is no Ed25519 key
//! anywhere. The treasury can hold any token and authorize any call, and it
//! changes its own signers and threshold only with N approvals.
//!
//! Treasuries are created by the Kikko factory. When the signer set changes
//! the treasury tells the factory, which publishes it, so a wallet can find
//! the treasuries its key belongs to.
#![no_std]

soroban_sdk::contractmeta!(key = "Description", val = "Kikko treasury: an account that needs M of N ML-DSA-65 approvals");

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    crypto::Hash,
    Address, Bytes, BytesN, Env, Map, Vec,
};

pub const PUBLIC_KEY_LEN: usize = 1952;
pub const SIGNATURE_LEN: usize = 3309;

/// FIPS 204 context string treasury approvals are signed with. A signer's
/// vault signatures (made with another context) never count as approvals,
/// and approvals never authorize the signer's vault.
pub const CONTEXT: &[u8] = b"kikko:treasury:v1";

/// Most signers a treasury can have. Ten approvals cost about 25M of the
/// 400M instructions a transaction may use, and 33 KB of its 132 KB.
pub const MAX_SIGNERS: u32 = 10;

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 7 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;

#[derive(Clone)]
#[contracttype]
pub enum DataKey {
    Factory,
    Threshold,
    /// Signer id (`sha256(public key)`) -> public key.
    Signers,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum TreasuryError {
    // Treasury errors start at 201 so they cannot be mistaken for token or
    // vault errors.
    InvalidConfig = 201,
    NotEnoughApprovals = 202,
    UnknownSigner = 203,
    ApprovalsNotSorted = 204,
    SignerExists = 205,
    TooManySigners = 206,
    WouldBreakThreshold = 207,
}

/// One signer's approval of an authorization payload.
#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct Approval {
    /// `sha256` of the signer's public key.
    pub signer: BytesN<32>,
    pub signature: BytesN<SIGNATURE_LEN>,
}

#[contractevent(topics = ["signer_added"])]
pub struct SignerAdded {
    #[topic]
    pub signer: BytesN<32>,
}

#[contractevent(topics = ["signer_removed"])]
pub struct SignerRemoved {
    #[topic]
    pub signer: BytesN<32>,
}

#[contractevent(topics = ["threshold_changed"])]
pub struct ThresholdChanged {
    pub threshold: u32,
}

/// The part of the factory the treasury calls back into.
#[contractclient(name = "FactoryClient")]
pub trait FactoryInterface {
    fn treasury_member(env: Env, treasury: Address, signer: BytesN<32>, added: bool);
}

#[contract]
pub struct PqTreasury;

pub fn key_hash(env: &Env, public_key: &BytesN<PUBLIC_KEY_LEN>) -> BytesN<32> {
    let bytes: Bytes = public_key.clone().into();
    env.crypto().sha256(&bytes).to_bytes()
}

fn extend_instance(env: &Env) {
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn signers_map(env: &Env) -> Map<BytesN<32>, BytesN<PUBLIC_KEY_LEN>> {
    env.storage().instance().get(&DataKey::Signers).unwrap()
}

fn threshold(env: &Env) -> u32 {
    env.storage().instance().get(&DataKey::Threshold).unwrap()
}

fn notify_factory(env: &Env, signer: &BytesN<32>, added: bool) {
    let factory: Address = env.storage().instance().get(&DataKey::Factory).unwrap();
    FactoryClient::new(env, &factory).treasury_member(&env.current_contract_address(), signer, &added);
}

#[contractimpl]
impl PqTreasury {
    /// `signers` are ML-DSA-65 public keys; `threshold` of them must approve.
    pub fn __constructor(
        env: Env,
        factory: Address,
        signers: Vec<BytesN<PUBLIC_KEY_LEN>>,
        threshold: u32,
    ) -> Result<(), TreasuryError> {
        if threshold == 0 || threshold > signers.len() || signers.len() > MAX_SIGNERS {
            return Err(TreasuryError::InvalidConfig);
        }
        let mut map = Map::new(&env);
        for public_key in signers.iter() {
            let id = key_hash(&env, &public_key);
            if map.contains_key(id.clone()) {
                return Err(TreasuryError::SignerExists);
            }
            map.set(id, public_key);
        }
        env.storage().instance().set(&DataKey::Factory, &factory);
        env.storage().instance().set(&DataKey::Signers, &map);
        env.storage().instance().set(&DataKey::Threshold, &threshold);
        extend_instance(&env);
        Ok(())
    }

    pub fn factory(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Factory).unwrap()
    }

    /// How many approvals an authorization needs.
    pub fn threshold(env: Env) -> u32 {
        threshold(&env)
    }

    /// Signer ids, in ascending order (the order approvals must be given in).
    pub fn signers(env: Env) -> Vec<BytesN<32>> {
        signers_map(&env).keys()
    }

    pub fn signer_key(env: Env, signer: BytesN<32>) -> Option<BytesN<PUBLIC_KEY_LEN>> {
        signers_map(&env).get(signer)
    }

    /// Adds a signer. Needs `threshold` approvals.
    pub fn add_signer(env: Env, public_key: BytesN<PUBLIC_KEY_LEN>) -> Result<(), TreasuryError> {
        env.current_contract_address().require_auth();
        let mut map = signers_map(&env);
        if map.len() >= MAX_SIGNERS {
            return Err(TreasuryError::TooManySigners);
        }
        let id = key_hash(&env, &public_key);
        if map.contains_key(id.clone()) {
            return Err(TreasuryError::SignerExists);
        }
        map.set(id.clone(), public_key);
        env.storage().instance().set(&DataKey::Signers, &map);
        extend_instance(&env);
        notify_factory(&env, &id, true);
        SignerAdded { signer: id }.publish(&env);
        Ok(())
    }

    /// Removes a signer, as long as enough remain to reach the threshold.
    /// Needs `threshold` approvals.
    pub fn remove_signer(env: Env, signer: BytesN<32>) -> Result<(), TreasuryError> {
        env.current_contract_address().require_auth();
        let mut map = signers_map(&env);
        if !map.contains_key(signer.clone()) {
            return Err(TreasuryError::UnknownSigner);
        }
        if map.len() - 1 < threshold(&env) {
            return Err(TreasuryError::WouldBreakThreshold);
        }
        map.remove(signer.clone());
        env.storage().instance().set(&DataKey::Signers, &map);
        extend_instance(&env);
        notify_factory(&env, &signer, false);
        SignerRemoved { signer }.publish(&env);
        Ok(())
    }

    /// Swaps one signer's key for another, e.g. after that signer rotated
    /// their vault key. Needs `threshold` approvals.
    pub fn replace_signer(
        env: Env,
        signer: BytesN<32>,
        public_key: BytesN<PUBLIC_KEY_LEN>,
    ) -> Result<(), TreasuryError> {
        env.current_contract_address().require_auth();
        let mut map = signers_map(&env);
        if !map.contains_key(signer.clone()) {
            return Err(TreasuryError::UnknownSigner);
        }
        let id = key_hash(&env, &public_key);
        if map.contains_key(id.clone()) {
            return Err(TreasuryError::SignerExists);
        }
        map.remove(signer.clone());
        map.set(id.clone(), public_key);
        env.storage().instance().set(&DataKey::Signers, &map);
        extend_instance(&env);
        notify_factory(&env, &signer, false);
        notify_factory(&env, &id, true);
        SignerRemoved { signer }.publish(&env);
        SignerAdded { signer: id }.publish(&env);
        Ok(())
    }

    /// Changes how many approvals are needed. Needs the current threshold.
    pub fn set_threshold(env: Env, threshold: u32) -> Result<(), TreasuryError> {
        env.current_contract_address().require_auth();
        if threshold == 0 || threshold > signers_map(&env).len() {
            return Err(TreasuryError::InvalidConfig);
        }
        env.storage().instance().set(&DataKey::Threshold, &threshold);
        extend_instance(&env);
        ThresholdChanged { threshold }.publish(&env);
        Ok(())
    }
}

#[contractimpl]
impl CustomAccountInterface for PqTreasury {
    /// Approvals sorted by signer id, at least `threshold` of them.
    type Signature = Vec<Approval>;
    type Error = TreasuryError;

    // Each approval is a pure ML-DSA-65 signature over the raw 32-byte
    // `signature_payload` with `CONTEXT`. Sorting by signer id rules out
    // counting one signer twice. The host traps on any signature that does
    // not verify, which fails the authorization.
    #[allow(non_snake_case)]
    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        approvals: Vec<Approval>,
        _auth_contexts: Vec<Context>,
    ) -> Result<(), TreasuryError> {
        if approvals.len() < threshold(&env) {
            return Err(TreasuryError::NotEnoughApprovals);
        }
        let map = signers_map(&env);
        let payload: Bytes = signature_payload.into();
        let context = Bytes::from_slice(&env, CONTEXT);
        let mut previous: Option<BytesN<32>> = None;
        for approval in approvals.iter() {
            if let Some(prev) = &previous {
                if *prev >= approval.signer {
                    return Err(TreasuryError::ApprovalsNotSorted);
                }
            }
            let public_key = map
                .get(approval.signer.clone())
                .ok_or(TreasuryError::UnknownSigner)?;
            env.crypto()
                .ml_dsa_65_verify(&public_key, &payload, &approval.signature, &context);
            previous = Some(approval.signer);
        }
        extend_instance(&env);
        Ok(())
    }
}

#[cfg(test)]
mod test;
