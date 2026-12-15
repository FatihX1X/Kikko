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
#![no_std]

soroban_sdk::contractmeta!(key = "Description", val = "Kikko vault: an account that only moves funds with an ML-DSA-65 signature");

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    crypto::Hash,
    Address, Bytes, BytesN, Env, Vec,
};

/// Size in bytes of an encoded ML-DSA-65 public key.
pub const PUBLIC_KEY_LEN: usize = 1952;
/// Size in bytes of an encoded ML-DSA-65 signature.
pub const SIGNATURE_LEN: usize = 3309;

/// FIPS 204 context string the owner signs with. It binds signatures to this
/// account type: a signature made for anything else does not verify here.
pub const CONTEXT: &[u8] = b"kikko:auth:v1";

// Storage is kept alive for roughly 30 days and topped up whenever the
// account is used.
const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 7 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;

#[derive(Clone)]
#[contracttype]
pub enum DataKey {
    Owner,
    Factory,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum AccountError {
    SameKey = 1,
}

#[contractevent(topics = ["key_rotated"])]
pub struct KeyRotated {
    pub old_key_hash: BytesN<32>,
    pub new_key_hash: BytesN<32>,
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

fn extend_instance(env: &Env) {
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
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

    /// Replaces the owner key. Must be authorized by the current key.
    pub fn rotate_key(env: Env, new_public_key: BytesN<PUBLIC_KEY_LEN>) -> Result<(), AccountError> {
        let this = env.current_contract_address();
        this.require_auth();

        let old_public_key = Self::public_key(env.clone());
        if old_public_key == new_public_key {
            return Err(AccountError::SameKey);
        }
        let old_key_hash = key_hash(&env, &old_public_key);
        let new_key_hash = key_hash(&env, &new_public_key);

        env.storage().instance().set(&DataKey::Owner, &new_public_key);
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
}

#[contractimpl]
impl CustomAccountInterface for PqAccount {
    type Signature = BytesN<SIGNATURE_LEN>;
    type Error = AccountError;

    // The signature is pure (not pre-hashed) ML-DSA-65 over the raw 32-byte
    // `signature_payload`, with `CONTEXT`. The host traps if it does not
    // verify, which fails the authorization.
    #[allow(non_snake_case)]
    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signature: BytesN<SIGNATURE_LEN>,
        _auth_contexts: Vec<Context>,
    ) -> Result<(), AccountError> {
        let public_key: BytesN<PUBLIC_KEY_LEN> =
            env.storage().instance().get(&DataKey::Owner).unwrap();
        let context = Bytes::from_slice(&env, CONTEXT);
        env.crypto()
            .ml_dsa_65_verify(&public_key, &signature_payload.into(), &signature, &context);
        extend_instance(&env);
        Ok(())
    }
}

#[cfg(test)]
mod test;
