use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token, Address, BytesN, Env,
};

struct Setup {
    env: Env,
    client: OrbitEscrowClient<'static>,
    token_id: Address,
    buyer: Address,
    seller: Address,
}

fn setup() -> Setup {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);

    let contract_id = env.register(OrbitEscrow, ());
    let client = OrbitEscrowClient::new(&env, &contract_id);

    let admin = Address::generate(&env);
    let token_contract = env.register_stellar_asset_contract_v2(admin);
    let token_id = token_contract.address();
    let token_admin = token::StellarAssetClient::new(&env, &token_id);

    let buyer = Address::generate(&env);
    let seller = Address::generate(&env);
    token_admin.mint(&buyer, &10_000);

    Setup {
        env,
        client,
        token_id,
        buyer,
        seller,
    }
}

fn balance(s: &Setup, who: &Address) -> i128 {
    token::Client::new(&s.env, &s.token_id).balance(who)
}

#[test]
fn create_and_release_pays_seller() {
    let s = setup();
    let task_hash = BytesN::from_array(&s.env, &[7u8; 32]);
    let id = s.client.create(
        &s.buyer,
        &s.seller,
        &s.token_id,
        &2_500,
        &2_000,
        &task_hash,
    );
    assert_eq!(id, 0);
    assert_eq!(balance(&s, &s.buyer), 7_500);
    assert_eq!(balance(&s, &s.seller), 0);

    let escrow = s.client.get(&id);
    assert_eq!(escrow.status, Status::Funded);
    assert_eq!(escrow.amount, 2_500);

    let proof_hash = BytesN::from_array(&s.env, &[9u8; 32]);
    s.client.release(&id, &proof_hash);
    assert_eq!(balance(&s, &s.seller), 2_500);

    let escrow = s.client.get(&id);
    assert_eq!(escrow.status, Status::Released);
    assert_eq!(escrow.proof_hash, Some(proof_hash));
}

#[test]
fn refund_after_deadline_returns_funds() {
    let s = setup();
    let task_hash = BytesN::from_array(&s.env, &[1u8; 32]);
    let id = s.client.create(
        &s.buyer,
        &s.seller,
        &s.token_id,
        &4_000,
        &2_000,
        &task_hash,
    );
    assert_eq!(balance(&s, &s.buyer), 6_000);

    // Before the deadline the refund must fail.
    assert!(s.client.try_refund(&id).is_err());

    s.env.ledger().set_timestamp(2_000);
    s.client.refund(&id);
    assert_eq!(balance(&s, &s.buyer), 10_000);
    assert_eq!(s.client.get(&id).status, Status::Refunded);
}

#[test]
fn double_settle_is_rejected() {
    let s = setup();
    let task_hash = BytesN::from_array(&s.env, &[2u8; 32]);
    let proof_hash = BytesN::from_array(&s.env, &[3u8; 32]);
    let id = s.client.create(
        &s.buyer,
        &s.seller,
        &s.token_id,
        &1_000,
        &2_000,
        &task_hash,
    );
    s.client.release(&id, &proof_hash);

    // Neither a second release nor a late refund may move funds again.
    assert!(s.client.try_release(&id, &proof_hash).is_err());
    s.env.ledger().set_timestamp(3_000);
    assert!(s.client.try_refund(&id).is_err());
    assert_eq!(balance(&s, &s.seller), 1_000);
    assert_eq!(balance(&s, &s.buyer), 9_000);
}

#[test]
fn invalid_create_inputs_are_rejected() {
    let s = setup();
    let task_hash = BytesN::from_array(&s.env, &[4u8; 32]);

    // Zero amount.
    assert!(s
        .client
        .try_create(&s.buyer, &s.seller, &s.token_id, &0, &2_000, &task_hash)
        .is_err());
    // Deadline in the past (ledger time is 1_000).
    assert!(s
        .client
        .try_create(&s.buyer, &s.seller, &s.token_id, &100, &500, &task_hash)
        .is_err());
    // Buyer == seller.
    assert!(s
        .client
        .try_create(&s.buyer, &s.buyer, &s.token_id, &100, &2_000, &task_hash)
        .is_err());

    assert_eq!(s.client.count(), 0);
    assert_eq!(balance(&s, &s.buyer), 10_000);
}

#[test]
fn unknown_escrow_is_not_found() {
    let s = setup();
    assert!(s.client.try_get(&42).is_err());
    assert!(s.client.try_refund(&42).is_err());
}
