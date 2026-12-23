//! Kikko factory.
//!
//! Deploys Kikko vault accounts at deterministic addresses and keeps the
//! `sha256(public key) -> account` index wallets use to find an account from
//! its recovery phrase. It also deploys N-of-M treasuries and publishes their
//! signer changes, and offers `migrate`, which moves several token balances
//! from a classic `G...` account into a Kikko account or treasury under a
//! single signature.
//!
//! The code new vaults get can change, and so can who decides about it. Both
//! are up to the admin, and the admin is always a Kikko treasury where at
//! least two ML-DSA-65 keys must approve: the factory creates the first one
//! itself and accepts nothing else after it. A change is announced on-chain
//! and takes effect only after a fixed delay.
#![no_std]

soroban_sdk::contractmeta!(key = "Description", val = "Kikko factory: deploys Kikko vaults and treasuries");

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, token,
    Address, Bytes, BytesN, ContractExecutable, Env, Vec,
};

pub const PUBLIC_KEY_LEN: usize = 1952;

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 7 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;

/// Fewest keys that must approve for the admin to change anything.
pub const MIN_ADMIN_THRESHOLD: u32 = 2;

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
    /// The treasury that may change the account code new vaults get (and
    /// existing vaults can update to), and name another admin.
    Admin,
    /// How long an announced change waits, in seconds.
    Delay,
    /// The change that is waiting, if any.
    Change,
}

/// What the admin can change.
#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub enum Change {
    /// The code new vaults get.
    AccountWasm(BytesN<32>),
    /// The admin: another treasury of this factory.
    Admin(Address),
}

/// An announced change and when it may take effect.
#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct PendingChange {
    pub change: Change,
    pub ready_at: u64,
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
    /// The admin must be a treasury where at least two keys approve.
    AdminNeedsTwoKeys = 9,
    /// Another change is waiting; it has to finish or be cancelled first.
    ChangeUnderWay = 10,
    NoChange = 11,
    TooEarly = 12,
}

#[contractevent(topics = ["change_proposed"])]
pub struct ChangeProposed {
    pub change: Change,
    pub ready_at: u64,
}

#[contractevent(topics = ["change_cancelled"])]
pub struct ChangeCancelled {
    pub change: Change,
}

#[contractevent(topics = ["change_made"])]
pub struct ChangeMade {
    pub change: Change,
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

/// The part of a treasury the factory reads.
#[contractclient(name = "TreasuryThresholdClient")]
pub trait TreasuryThreshold {
    fn threshold(env: Env) -> u32;
}

#[contract]
pub struct PqFactory;

/// Asks the admin to approve the current call. The admin's own signers could
/// lower its threshold later, so this checks it every time.
fn require_admin(env: &Env) -> Result<(), FactoryError> {
    let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
    require_two_keys(env, &admin)?;
    admin.require_auth();
    Ok(())
}

fn require_two_keys(env: &Env, treasury: &Address) -> Result<(), FactoryError> {
    if TreasuryThresholdClient::new(env, treasury).threshold() < MIN_ADMIN_THRESHOLD {
        return Err(FactoryError::AdminNeedsTwoKeys);
    }
    Ok(())
}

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
    /// Creates the factory together with its admin, a treasury where
    /// `admin_threshold` of the ML-DSA-65 keys in `admin_signers` must
    /// approve. Whoever deploys the factory gets no rights over it. `delay`
    /// is how many seconds a change waits and can never be changed.
    pub fn __constructor(
        env: Env,
        account_wasm: BytesN<32>,
        treasury_wasm: BytesN<32>,
        admin_signers: Vec<BytesN<PUBLIC_KEY_LEN>>,
        admin_threshold: u32,
        delay: u64,
    ) -> Result<(), FactoryError> {
        if admin_threshold < MIN_ADMIN_THRESHOLD {
            return Err(FactoryError::AdminNeedsTwoKeys);
        }
        env.storage().instance().set(&DataKey::AccountWasm, &account_wasm);
        env.storage().instance().set(&DataKey::TreasuryWasm, &treasury_wasm);
        env.storage().instance().set(&DataKey::Delay, &delay);
        let salt = env.crypto().sha256(&Bytes::from_slice(&env, b"kikko:admin")).to_bytes();
        let admin = Self::deploy_treasury(env.clone(), admin_signers, admin_threshold, salt)?;
        env.storage().instance().set(&DataKey::Admin, &admin);
        Ok(())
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

    /// The treasury whose signers decide about changes.
    pub fn admin(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Admin).unwrap()
    }

    /// How long an announced change waits, in seconds.
    pub fn delay(env: Env) -> u64 {
        env.storage().instance().get(&DataKey::Delay).unwrap()
    }

    /// The change that is waiting, if any.
    pub fn pending_change(env: Env) -> Option<PendingChange> {
        env.storage().instance().get(&DataKey::Change)
    }

    /// Announces a change. It takes effect with `finish_change`, no sooner
    /// than the delay from now. Returns that time. Must be authorized by the
    /// admin; a new admin must be a treasury of this factory with at least
    /// two approvals.
    pub fn propose_change(env: Env, change: Change) -> Result<u64, FactoryError> {
        require_admin(&env)?;
        if env.storage().instance().has(&DataKey::Change) {
            return Err(FactoryError::ChangeUnderWay);
        }
        if let Change::Admin(admin) = &change {
            if !Self::is_treasury(env.clone(), admin.clone()) {
                return Err(FactoryError::NotATreasury);
            }
            require_two_keys(&env, admin)?;
        }
        let ready_at = env.ledger().timestamp() + Self::delay(env.clone());
        env.storage().instance().set(
            &DataKey::Change,
            &PendingChange {
                change: change.clone(),
                ready_at,
            },
        );
        extend_instance(&env);
        ChangeProposed { change, ready_at }.publish(&env);
        Ok(ready_at)
    }

    /// Withdraws the waiting change. Must be authorized by the admin.
    pub fn cancel_change(env: Env) -> Result<(), FactoryError> {
        require_admin(&env)?;
        let pending = Self::pending_change(env.clone()).ok_or(FactoryError::NoChange)?;
        env.storage().instance().remove(&DataKey::Change);
        extend_instance(&env);
        ChangeCancelled {
            change: pending.change,
        }
        .publish(&env);
        Ok(())
    }

    /// Makes the waiting change once its delay is over. Anyone may call this.
    pub fn finish_change(env: Env) -> Result<(), FactoryError> {
        let pending = Self::pending_change(env.clone()).ok_or(FactoryError::NoChange)?;
        if env.ledger().timestamp() < pending.ready_at {
            return Err(FactoryError::TooEarly);
        }
        match &pending.change {
            Change::AccountWasm(wasm) => env.storage().instance().set(&DataKey::AccountWasm, wasm),
            Change::Admin(admin) => env.storage().instance().set(&DataKey::Admin, admin),
        }
        env.storage().instance().remove(&DataKey::Change);
        extend_instance(&env);
        ChangeMade {
            change: pending.change,
        }
        .publish(&env);
        Ok(())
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
