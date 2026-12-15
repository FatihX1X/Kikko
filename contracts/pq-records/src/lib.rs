//! Kikko signed records.
//!
//! A registry where a Kikko vault or treasury signs the hash of a document.
//! The signature is the account's own post-quantum authorization: a vault
//! approves with its ML-DSA-65 key, a treasury with N of its M keys. The
//! registry stores who signed which hash and when, and which vault key was
//! used, so anyone can later check a document against the chain.
//!
//! Only the 32-byte hash is stored. The document itself never leaves the
//! signer's device.
#![no_std]

soroban_sdk::contractmeta!(key = "Description", val = "Kikko signed records: document hashes signed by Kikko accounts");

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, Address,
    Bytes, BytesN, Env, Vec,
};

pub const PUBLIC_KEY_LEN: usize = 1952;
/// Most accounts that can sign one document.
pub const MAX_SIGNERS_PER_DOCUMENT: u32 = 20;

const DAY_IN_LEDGERS: u32 = 17_280;
const INSTANCE_TTL_THRESHOLD: u32 = 7 * DAY_IN_LEDGERS;
const INSTANCE_TTL_EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;
// Records stay live for about 90 days after their last write. After that
// they are archived, not deleted, and can be restored at any time.
const RECORD_TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const RECORD_TTL_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;

#[derive(Clone)]
#[contracttype]
pub enum DataKey {
    Factory,
    /// (document hash, signer) -> attestation.
    Attestation(BytesN<32>, Address),
    /// Document hash -> accounts that signed it, in signing order.
    Signers(BytesN<32>),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum RecordsError {
    // Registry errors start at 301 so they cannot be mistaken for others.
    NotKikkoAccount = 301,
    AlreadySigned = 302,
    NotSigned = 303,
    TooManySigners = 304,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct Attestation {
    pub signer: Address,
    pub ledger: u32,
    /// Ledger close time, seconds since the Unix epoch.
    pub timestamp: u64,
    /// `sha256` of the vault's ML-DSA key at signing time; none for a treasury.
    pub key_hash: Option<BytesN<32>>,
    /// Ledger the signer withdrew the signature in; 0 while it stands.
    pub revoked_ledger: u32,
}

#[contractevent(topics = ["signed"])]
pub struct Signed {
    #[topic]
    pub document: BytesN<32>,
    #[topic]
    pub signer: Address,
    pub key_hash: Option<BytesN<32>>,
}

#[contractevent(topics = ["revoked"])]
pub struct Revoked {
    #[topic]
    pub document: BytesN<32>,
    #[topic]
    pub signer: Address,
}

#[contractclient(name = "FactoryClient")]
pub trait FactoryInterface {
    fn is_account(env: Env, account: Address) -> bool;
    fn is_treasury(env: Env, treasury: Address) -> bool;
}

#[contractclient(name = "VaultClient")]
pub trait VaultInterface {
    fn public_key(env: Env) -> BytesN<PUBLIC_KEY_LEN>;
}

#[contract]
pub struct PqRecords;

fn extend_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND_TO);
}

fn keep(env: &Env, key: &DataKey) {
    env.storage()
        .persistent()
        .extend_ttl(key, RECORD_TTL_THRESHOLD, RECORD_TTL_EXTEND_TO);
}

#[contractimpl]
impl PqRecords {
    pub fn __constructor(env: Env, factory: Address) {
        env.storage().instance().set(&DataKey::Factory, &factory);
        extend_instance(&env);
    }

    pub fn factory(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Factory).unwrap()
    }

    /// Records that `signer` signs the document whose SHA-256 is `document`.
    /// `signer` must be a Kikko vault or treasury and must authorize the call.
    pub fn sign(env: Env, signer: Address, document: BytesN<32>) -> Result<Attestation, RecordsError> {
        signer.require_auth();

        let factory = FactoryClient::new(&env, &Self::factory(env.clone()));
        let key_hash = if factory.is_account(&signer) {
            let public_key: Bytes = VaultClient::new(&env, &signer).public_key().into();
            Some(env.crypto().sha256(&public_key).to_bytes())
        } else if factory.is_treasury(&signer) {
            None
        } else {
            return Err(RecordsError::NotKikkoAccount);
        };

        let key = DataKey::Attestation(document.clone(), signer.clone());
        let existing: Option<Attestation> = env.storage().persistent().get(&key);
        if matches!(&existing, Some(a) if a.revoked_ledger == 0) {
            return Err(RecordsError::AlreadySigned);
        }
        if existing.is_none() {
            let list_key = DataKey::Signers(document.clone());
            let mut signers: Vec<Address> =
                env.storage().persistent().get(&list_key).unwrap_or(Vec::new(&env));
            if signers.len() >= MAX_SIGNERS_PER_DOCUMENT {
                return Err(RecordsError::TooManySigners);
            }
            signers.push_back(signer.clone());
            env.storage().persistent().set(&list_key, &signers);
            keep(&env, &list_key);
        }

        let attestation = Attestation {
            signer: signer.clone(),
            ledger: env.ledger().sequence(),
            timestamp: env.ledger().timestamp(),
            key_hash: key_hash.clone(),
            revoked_ledger: 0,
        };
        env.storage().persistent().set(&key, &attestation);
        keep(&env, &key);
        extend_instance(&env);

        Signed {
            document,
            signer,
            key_hash,
        }
        .publish(&env);
        Ok(attestation)
    }

    /// Withdraws `signer`'s signature of `document`. The record stays, marked
    /// with the ledger it was withdrawn in.
    pub fn revoke(env: Env, signer: Address, document: BytesN<32>) -> Result<(), RecordsError> {
        signer.require_auth();
        let key = DataKey::Attestation(document.clone(), signer.clone());
        let mut attestation: Attestation = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(RecordsError::NotSigned)?;
        if attestation.revoked_ledger != 0 {
            return Err(RecordsError::NotSigned);
        }
        attestation.revoked_ledger = env.ledger().sequence();
        env.storage().persistent().set(&key, &attestation);
        keep(&env, &key);
        extend_instance(&env);
        Revoked { document, signer }.publish(&env);
        Ok(())
    }

    /// `signer`'s record for `document`, if any.
    pub fn attestation(env: Env, document: BytesN<32>, signer: Address) -> Option<Attestation> {
        env.storage()
            .persistent()
            .get(&DataKey::Attestation(document, signer))
    }

    /// Every record for `document`, in signing order.
    pub fn attestations(env: Env, document: BytesN<32>) -> Vec<Attestation> {
        let signers: Vec<Address> = env
            .storage()
            .persistent()
            .get(&DataKey::Signers(document.clone()))
            .unwrap_or(Vec::new(&env));
        let mut out = Vec::new(&env);
        for signer in signers.iter() {
            if let Some(a) = Self::attestation(env.clone(), document.clone(), signer) {
                out.push_back(a);
            }
        }
        out
    }
}

#[cfg(test)]
mod test;
