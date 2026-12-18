//! Kikko factory.
//!
//! Deploys Kikko vault accounts at deterministic addresses and keeps the
//! `sha256(public key) -> account` index wallets use to find an account from
//! its recovery phrase. It also deploys N-of-M treasuries and publishes their
//! signer changes, and offers `migrate`, which moves several token balances
//! from a classic `G...` account into a Kikko account or treasury under a
//! single signature.
#![no_std]

soroban_sdk::contractmeta!(key = "Description", val = "Kikko factory: deploys Kikko vaults and treasuries");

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
    /// Wasm hash of the treasury contract this factory deploys.
    TreasuryWasm,
    /// Marks an address as a treasury deployed by this factory.
    Treasury(Address),
    /// Who may change the account code new vaults get (and existing vaults can update to).
    Admin,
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
    TreasuryExists = 7,
    NotATreasury = 8,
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

#[contractevent(topics = ["treasury_created"])]
pub struct TreasuryCreated {
    #[topic]
    pub treasury: Address,
    pub threshold: u32,
    /// `sha256` of each signer's public key.
    pub signers: Vec<BytesN<32>>,
}

/// A signer joined (`added`) or left a treasury. Lets a wallet find the
/// treasuries its key belongs to.
#[contractevent(topics = ["treasury_member"])]
pub struct TreasuryMember {
    #[topic]
    pub treasury: Address,
    #[topic]
    pub signer: BytesN<32>,
    pub added: bool,
}

#[contract]
pub struct PqFactory;

/// Salt for a treasury: domain-separated so it can never equal a vault's.
fn treasury_salt(env: &Env, salt: &BytesN<32>) -> BytesN<32> {
    let mut bytes = Bytes::from_slice(env, b"kikko:treasury:");
    bytes.append(&salt.clone().into());
    env.crypto().sha256(&bytes).to_bytes()
}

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
    pub fn __constructor(env: Env, account_wasm: BytesN<32>, treasury_wasm: BytesN<32>, admin: Address) {
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::AccountWasm, &account_wasm);
        env.storage().instance().set(&DataKey::TreasuryWasm, &treasury_wasm);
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

    /// The account code new vaults get. A vault's owner can move an existing
    /// vault to it with the vault's `upgrade`; nothing changes a vault's code
    /// without its owner's signature.
    pub fn account_wasm(env: Env) -> BytesN<32> {
        env.storage().instance().get(&DataKey::AccountWasm).unwrap()
    }

    /// Changes the account code new vaults get. Must be authorized by the admin.
    pub fn set_account_wasm(env: Env, wasm: BytesN<32>) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();
        env.storage().instance().set(&DataKey::AccountWasm, &wasm);
        extend_instance(&env);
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

    /// Deploys an N-of-M treasury. `signers` are ML-DSA-65 public keys and
    /// `salt` is any 32 random bytes chosen by the creator. Anyone may call
    /// this; only the signers can ever move the treasury's funds.
    pub fn deploy_treasury(
        env: Env,
        signers: Vec<BytesN<PUBLIC_KEY_LEN>>,
        threshold: u32,
        salt: BytesN<32>,
    ) -> Result<Address, FactoryError> {
        extend_instance(&env);
        let deployer = env.deployer().with_current_contract(treasury_salt(&env, &salt));
        if env.storage().persistent().has(&DataKey::Treasury(deployer.deployed_address())) {
            return Err(FactoryError::TreasuryExists);
        }
        let wasm: BytesN<32> = env.storage().instance().get(&DataKey::TreasuryWasm).unwrap();
        let mut ids = Vec::new(&env);
        for public_key in signers.iter() {
            ids.push_back(key_hash(&env, &public_key));
        }
        // The treasury's constructor checks the signers and threshold.
        let treasury = deployer.deploy_contract(
            ContractExecutable::Wasm(wasm),
            (env.current_contract_address(), signers, threshold),
        );
        set_persistent(&env, &DataKey::Treasury(treasury.clone()), &true);
        TreasuryCreated {
            treasury: treasury.clone(),
            threshold,
            signers: ids,
        }
        .publish(&env);
        Ok(treasury)
    }

    /// The address `deploy_treasury` creates for `salt`.
    pub fn predict_treasury(env: Env, salt: BytesN<32>) -> Address {
        env.deployer()
            .with_current_contract(treasury_salt(&env, &salt))
            .deployed_address()
    }

    /// Whether `treasury` was deployed by this factory.
    pub fn is_treasury(env: Env, treasury: Address) -> bool {
        get_persistent::<bool>(&env, &DataKey::Treasury(treasury)).unwrap_or(false)
    }

    /// Called by a treasury when a signer joins or leaves.
    pub fn treasury_member(
        env: Env,
        treasury: Address,
        signer: BytesN<32>,
        added: bool,
    ) -> Result<(), FactoryError> {
        treasury.require_auth();
        if !Self::is_treasury(env.clone(), treasury.clone()) {
            return Err(FactoryError::NotATreasury);
        }
        extend_instance(&env);
        TreasuryMember {
            treasury,
            signer,
            added,
        }
        .publish(&env);
        Ok(())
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

    /// Moves `amounts[i]` of `tokens[i]` from `from` to the Kikko account or
    /// treasury `to`, all under one authorization by `from`.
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
        if !Self::is_account(env.clone(), to.clone()) && !Self::is_treasury(env.clone(), to.clone()) {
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
