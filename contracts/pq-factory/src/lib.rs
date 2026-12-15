//! Kikko factory.
//!
//! Deploys Kikko vault accounts at deterministic addresses and keeps the
//! `sha256(public key) -> account` index wallets use to find an account from
//! its recovery phrase. It also offers `migrate`, which moves several token
//! balances from a classic `G...` account into a Kikko account under a single
//! signature.
#![no_std]

soroban_sdk::contractmeta!(key = "Description", val = "Kikko factory: deploys Kikko vaults");

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Bytes,
    BytesN, ContractExecutable, Env, Vec,
};

pub const PUBLIC_KEY_LEN: usize = 1952;

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 7 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;

#[derive(Clone)]
#[contracttype]
pub enum DataKey {
    /// Wasm hash of the account contract this factory deploys.
    AccountWasm,
    /// Current owner key hash -> account.
    Account(BytesN<32>),
    /// Marks an address as an account deployed by this factory.
    Deployed(Address),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum FactoryError {
    /// The key was owned by an account once and has since been rotated away.
    KeyRetired = 1,
    NotAnAccount = 2,
    IndexMismatch = 3,
    KeyInUse = 4,
    LengthMismatch = 5,
    NothingToMigrate = 6,
}

#[contractevent(topics = ["account_created"])]
pub struct AccountCreated {
    #[topic]
    pub account: Address,
    pub key_hash: BytesN<32>,
}

#[contractevent(topics = ["migrated"])]
pub struct Migrated {
    #[topic]
    pub from: Address,
    #[topic]
    pub to: Address,
    pub tokens: Vec<Address>,
    pub amounts: Vec<i128>,
}

#[contract]
pub struct PqFactory;

fn key_hash(env: &Env, public_key: &BytesN<PUBLIC_KEY_LEN>) -> BytesN<32> {
    let bytes: Bytes = public_key.clone().into();
    env.crypto().sha256(&bytes).to_bytes()
}

fn extend_instance(env: &Env) {
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn get_persistent<V: soroban_sdk::TryFromVal<Env, soroban_sdk::Val>>(
    env: &Env,
    key: &DataKey,
) -> Option<V> {
    let value = env.storage().persistent().get(key);
    if value.is_some() {
        env.storage()
            .persistent()
            .extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
    value
}

fn set_persistent<V: soroban_sdk::IntoVal<Env, soroban_sdk::Val>>(
    env: &Env,
    key: &DataKey,
    value: &V,
) {
    env.storage().persistent().set(key, value);
    env.storage()
        .persistent()
        .extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

#[contractimpl]
impl PqFactory {
    pub fn __constructor(env: Env, account_wasm: BytesN<32>) {
        env.storage().instance().set(&DataKey::AccountWasm, &account_wasm);
        extend_instance(&env);
    }

    /// Deploys the account owned by `public_key`, or returns it if it already
    /// exists. Anyone may call this: the address only depends on the key, and
    /// only the key holder can ever move funds out of it.
    pub fn deploy(env: Env, public_key: BytesN<PUBLIC_KEY_LEN>) -> Result<Address, FactoryError> {
        extend_instance(&env);
        let hash = key_hash(&env, &public_key);
        if let Some(account) = get_persistent::<Address>(&env, &DataKey::Account(hash.clone())) {
            return Ok(account);
        }

        let deployer = env.deployer().with_current_contract(hash.clone());
        let predicted = deployer.deployed_address();
        if env.storage().persistent().has(&DataKey::Deployed(predicted)) {
            return Err(FactoryError::KeyRetired);
        }

        let wasm: BytesN<32> = env.storage().instance().get(&DataKey::AccountWasm).unwrap();
        let account = deployer.deploy_contract(
            ContractExecutable::Wasm(wasm),
            (env.current_contract_address(), public_key),
        );

        set_persistent(&env, &DataKey::Account(hash.clone()), &account);
        set_persistent(&env, &DataKey::Deployed(account.clone()), &true);
        AccountCreated {
            account: account.clone(),
            key_hash: hash,
        }
        .publish(&env);
        Ok(account)
    }

    /// The address `deploy` creates for `public_key` the first time.
    pub fn predict(env: Env, public_key: BytesN<PUBLIC_KEY_LEN>) -> Address {
        env.deployer()
            .with_current_contract(key_hash(&env, &public_key))
            .deployed_address()
    }

    /// The account currently owned by the key with this hash, if any.
    pub fn account_of(env: Env, key_hash: BytesN<32>) -> Option<Address> {
        get_persistent(&env, &DataKey::Account(key_hash))
    }

    /// Whether `account` was deployed by this factory.
    pub fn is_account(env: Env, account: Address) -> bool {
        get_persistent::<bool>(&env, &DataKey::Deployed(account)).unwrap_or(false)
    }

    /// Called by an account when its owner key is rotated.
    pub fn reindex(
        env: Env,
        account: Address,
        old_key_hash: BytesN<32>,
        new_key_hash: BytesN<32>,
    ) -> Result<(), FactoryError> {
        account.require_auth();
        if !Self::is_account(env.clone(), account.clone()) {
            return Err(FactoryError::NotAnAccount);
        }
        let indexed: Option<Address> =
            get_persistent(&env, &DataKey::Account(old_key_hash.clone()));
        if indexed != Some(account.clone()) {
            return Err(FactoryError::IndexMismatch);
        }
        if env
            .storage()
            .persistent()
            .has(&DataKey::Account(new_key_hash.clone()))
        {
            return Err(FactoryError::KeyInUse);
        }
        env.storage()
            .persistent()
            .remove(&DataKey::Account(old_key_hash));
        set_persistent(&env, &DataKey::Account(new_key_hash), &account);
        extend_instance(&env);
        Ok(())
    }

    /// Moves `amounts[i]` of `tokens[i]` from `from` to the Kikko account `to`,
    /// all under one authorization by `from`.
    pub fn migrate(
        env: Env,
        from: Address,
        to: Address,
        tokens: Vec<Address>,
        amounts: Vec<i128>,
    ) -> Result<(), FactoryError> {
        from.require_auth();
        if tokens.len() != amounts.len() {
            return Err(FactoryError::LengthMismatch);
        }
        if !Self::is_account(env.clone(), to.clone()) {
            return Err(FactoryError::NotAnAccount);
        }
        let mut moved = false;
        for (token_id, amount) in tokens.iter().zip(amounts.iter()) {
            if amount > 0 {
                token::Client::new(&env, &token_id).transfer(&from, &to, &amount);
                moved = true;
            }
        }
        if !moved {
            return Err(FactoryError::NothingToMigrate);
        }
        extend_instance(&env);
        Migrated {
            from,
            to,
            tokens,
            amounts,
        }
        .publish(&env);
        Ok(())
    }
}

#[cfg(test)]
mod test;
