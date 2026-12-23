//! Built only with the `moving` feature, as the last code for vaults of an
//! earlier deployment. Current vaults do not have it.
//!
//! The guard holds back what leaves the vault, but moving to the vault the
//! same key owns in the current deployment is not leaving. Such a transfer is
//! not charged to the guard, provided the new vault holds back at least as
//! much: a guard as strict as this one and no looser one waiting. Otherwise a
//! stolen key could skip the guard by going through a new vault.
use soroban_sdk::{
    auth::Context, contractclient, contractimpl, symbol_short, Address, BytesN, Env, TryFromVal,
};

use crate::{
    key_hash,
    security::{at_least_as_strict, Guard, GuardChange, GuardInfo},
    PqAccount, PqAccountArgs, PqAccountClient,
};

/// The factory of the current deployment.
pub const CURRENT_FACTORY: &str = "CCPWWDH7N6Q6O2HNHODP4DKAKLN46DQFYY4S4LN23FUJ3OYDZUMN7PY3";

#[contractclient(name = "CurrentFactoryClient")]
pub trait CurrentFactory {
    fn account_of(env: Env, key_hash: BytesN<32>) -> Option<Address>;
}

#[contractclient(name = "CurrentVaultClient")]
pub trait CurrentVault {
    fn guard(env: Env) -> GuardInfo;
    fn guard_change(env: Env) -> Option<GuardChange>;
}

#[contractimpl]
impl PqAccount {
    /// The vault this vault's key owns in the current deployment, if it has
    /// one. Transfers there do not count against the guard.
    pub fn successor(env: Env) -> Option<Address> {
        let factory = Address::from_str(&env, CURRENT_FACTORY);
        let owner = key_hash(&env, &Self::public_key(env.clone()));
        // An unreachable factory means no successor, never a stuck vault.
        CurrentFactoryClient::new(&env, &factory)
            .try_account_of(&owner)
            .ok()?
            .ok()?
    }
}

/// Whether `ctx` only moves a token to this vault's successor, and that vault
/// is guarded at least as strictly as `guard`.
pub(crate) fn moves_to_successor(env: &Env, ctx: &Context, guard: &Guard) -> bool {
    let Context::Contract(call) = ctx else {
        return false;
    };
    if call.fn_name != symbol_short!("transfer") || call.args.len() != 3 {
        return false;
    }
    let Ok(to) = Address::try_from_val(env, &call.args.get_unchecked(1)) else {
        return false;
    };
    if PqAccount::successor(env.clone()) != Some(to.clone()) {
        return false;
    }
    let vault = CurrentVaultClient::new(env, &to);
    let Ok(Ok(theirs)) = vault.try_guard() else {
        return false;
    };
    let theirs = (!theirs.limits.is_empty()).then_some(Guard {
        limits: theirs.limits,
        delay: theirs.delay,
    });
    at_least_as_strict(&theirs, guard) && vault.try_guard_change() == Ok(Ok(None))
}
