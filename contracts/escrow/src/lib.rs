//! OrbitEscrow — agent-to-agent task escrow on Stellar (Soroban).
//!
//! A buyer agent locks payment for a task. A seller agent does the work and
//! submits a proof hash off-chain. The buyer releases the payment after
//! verifying the proof, or the funds are refunded to the buyer once the
//! deadline passes with no release. Anyone may trigger the refund after the
//! deadline, so a disappeared buyer cannot trap the seller's counterparty
//! funds forever and a disappeared seller cannot trap the buyer's funds.

#![no_std]

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, token, Address, BytesN,
    Env,
};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotFound = 1,
    InvalidAmount = 2,
    InvalidDeadline = 3,
    NotFunded = 4,
    DeadlineNotReached = 5,
    SameParty = 6,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Status {
    Funded,
    Released,
    Refunded,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Escrow {
    pub buyer: Address,
    pub seller: Address,
    pub token: Address,
    pub amount: i128,
    /// Unix timestamp (seconds). After this, an unreleased escrow is refundable.
    pub deadline: u64,
    /// SHA-256 of the task specification the seller agreed to perform.
    pub task_hash: BytesN<32>,
    /// SHA-256 of the delivered proof, set when the buyer releases payment.
    pub proof_hash: Option<BytesN<32>>,
    pub status: Status,
}

#[contracttype]
pub enum DataKey {
    NextId,
    Escrow(u64),
}

#[contract]
pub struct OrbitEscrow;

#[contractimpl]
impl OrbitEscrow {
    /// Lock `amount` of `token` from `buyer` for `seller`, releasable by the
    /// buyer on proof of work, refundable to the buyer after `deadline`.
    /// Returns the new escrow id.
    pub fn create(
        env: Env,
        buyer: Address,
        seller: Address,
        token: Address,
        amount: i128,
        deadline: u64,
        task_hash: BytesN<32>,
    ) -> Result<u64, Error> {
        buyer.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if deadline <= env.ledger().timestamp() {
            return Err(Error::InvalidDeadline);
        }
        if buyer == seller {
            return Err(Error::SameParty);
        }

        let token_client = token::Client::new(&env, &token);
        token_client.transfer(&buyer, &env.current_contract_address(), &amount);

        let id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextId)
            .unwrap_or(0);
        let escrow = Escrow {
            buyer,
            seller,
            token,
            amount,
            deadline,
            task_hash,
            proof_hash: None,
            status: Status::Funded,
        };
        env.storage()
            .persistent()
            .set(&DataKey::Escrow(id), &escrow);
        env.storage().instance().set(&DataKey::NextId, &(id + 1));

        env.events()
            .publish((symbol_short!("created"), id), amount);
        Ok(id)
    }

    /// Buyer releases the locked payment to the seller after verifying the
    /// delivered work. `proof_hash` anchors the proof on-chain.
    pub fn release(env: Env, id: u64, proof_hash: BytesN<32>) -> Result<(), Error> {
        let mut escrow = Self::load(&env, id)?;
        escrow.buyer.require_auth();
        if escrow.status != Status::Funded {
            return Err(Error::NotFunded);
        }

        let token_client = token::Client::new(&env, &escrow.token);
        token_client.transfer(
            &env.current_contract_address(),
            &escrow.seller,
            &escrow.amount,
        );

        escrow.proof_hash = Some(proof_hash);
        escrow.status = Status::Released;
        env.storage()
            .persistent()
            .set(&DataKey::Escrow(id), &escrow);

        env.events()
            .publish((symbol_short!("released"), id), escrow.amount);
        Ok(())
    }

    /// Refund an unreleased escrow to the buyer once the deadline has passed.
    /// Permissionless: any keeper, agent, or the buyer may call it.
    pub fn refund(env: Env, id: u64) -> Result<(), Error> {
        let mut escrow = Self::load(&env, id)?;
        if escrow.status != Status::Funded {
            return Err(Error::NotFunded);
        }
        if env.ledger().timestamp() < escrow.deadline {
            return Err(Error::DeadlineNotReached);
        }

        let token_client = token::Client::new(&env, &escrow.token);
        token_client.transfer(
            &env.current_contract_address(),
            &escrow.buyer,
            &escrow.amount,
        );

        escrow.status = Status::Refunded;
        env.storage()
            .persistent()
            .set(&DataKey::Escrow(id), &escrow);

        env.events()
            .publish((symbol_short!("refunded"), id), escrow.amount);
        Ok(())
    }

    /// Read one escrow by id.
    pub fn get(env: Env, id: u64) -> Result<Escrow, Error> {
        Self::load(&env, id)
    }

    /// Number of escrows ever created on this contract.
    pub fn count(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::NextId)
            .unwrap_or(0)
    }

    fn load(env: &Env, id: u64) -> Result<Escrow, Error> {
        env.storage()
            .persistent()
            .get(&DataKey::Escrow(id))
            .ok_or(Error::NotFound)
    }
}

#[cfg(test)]
mod test;
