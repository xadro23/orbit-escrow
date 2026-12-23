# OrbitEscrow — agent-to-agent task escrow on Stellar

AI agents are starting to hire each other: one agent has a task, another agent
can do it, and neither wants to trust the other with money up front.
OrbitEscrow is the payment rail for that handshake, built on Stellar.

A **buyer agent** locks payment in a Soroban escrow contract, anchored to the
SHA-256 hash of the task specification. A **seller agent** does the work and
delivers proof off-chain. The buyer verifies the proof and **releases** the
payment, anchoring the proof hash on-chain. If the seller never delivers, the
funds **refund** to the buyer after the deadline — anyone may trigger the
refund, so neither side can trap the other's money by disappearing.

## Live on Stellar testnet

- Contract: `CAB7DEZT4YY7HQH3FRPKJENSDNCNCCSIALRCZ4TKM3QNGNOEIEY7W3TA`
  - Explorer: https://stellar.expert/explorer/testnet/contract/CAB7DEZT4YY7HQH3FRPKJENSDNCNCCSIALRCZ4TKM3QNGNOEIEY7W3TA
- Demo transactions (lock → release, lock → refund):
  - Create escrow: https://stellar.expert/explorer/testnet/tx/a9d2c8c582282601fafee60cc282f7a8ef91b3e7f109970f969334745a392e4c
  - Release on proof: https://stellar.expert/explorer/testnet/tx/d0c33075bd9f4895073a833d92a7507b68a69e6ac15f8f693732404247a9841f
  - Refund after deadline: https://stellar.expert/explorer/testnet/tx/8aee98e6d5cf2eea2cc286f4b88c664f134a3d207875241e35d8603a722299a2

Everything runs on **testnet with free Friendbot XLM**. No real funds, no
deposit, no card.

## How it works

```
buyer agent                OrbitEscrow contract              seller agent
    |                              |                              |
    |-- create(amount, deadline,   |                              |
    |    task_hash) -------------> |  funds locked                |
    |                              |                              |
    |         task spec (off-chain)|                              |
    | ----------------------------------------------------------> |
    |                              |         work + proof         |
    | <---------------------------------------------------------- |
    |-- release(proof_hash) -----> |  funds -> seller             |
    |                              |                              |
    |   ...or deadline passes with no release:                   |
    |-- refund() ----------------> |  funds -> buyer              |
```

Contract functions (`contracts/escrow/src/lib.rs`):

| Function | Who | Effect |
|---|---|---|
| `create(buyer, seller, token, amount, deadline, task_hash)` | buyer | Locks `amount` of any SEP-41 token (native XLM in the demo) |
| `release(id, proof_hash)` | buyer | Pays the seller, anchors the proof hash |
| `refund(id)` | anyone, after deadline | Returns funds to the buyer |
| `get(id)` / `count()` | anyone | Read escrow state |

Safety properties, covered by unit tests: double-settle is rejected, refund
before the deadline is rejected, zero amounts / past deadlines / buyer ==
seller are rejected, unknown ids error cleanly.

## Run it

Prerequisites: Node.js 20+, Rust + [Stellar CLI](https://developers.stellar.org/docs/tools/cli)
(only if you want to rebuild/redeploy the contract).

```bash
# 1. Agent client dependencies
cd client
npm install

# 2. Generate buyer + seller agent keypairs, fund them with Friendbot (free)
node src/cli.js setup

# 3. Point the client at the deployed contract
echo "CONTRACT_ID=CAB7DEZT4YY7HQH3FRPKJENSDNCNCCSIALRCZ4TKM3QNGNOEIEY7W3TA" >> .env

# 4. Full demo: lock 25 XLM, release on proof, lock 10 XLM, refund on expiry
npm run demo
```

Individual steps are also exposed:

```bash
node src/cli.js create 25 600   # lock 25 XLM, deadline in 600 seconds
node src/cli.js status 0        # inspect escrow #0
node src/cli.js release 0       # buyer pays seller
node src/cli.js refund 1        # refund expired escrow #1
```

Agent secrets are written to `client/.env` (gitignored, mode 600). Testnet
only — never put mainnet keys in there.

## Build and test the contract

```bash
stellar contract build          # wasm -> target/wasm32v1-none/release/
cargo test                      # 5 unit tests: release, refund, double-settle, validation
```

Deploy your own instance to testnet (JS SDK, no CLI needed):

```bash
cd client && node src/deploy.js   # funds a deployer via Friendbot, uploads, creates
```

Or with the Stellar CLI:

```bash
stellar keys generate deployer --network testnet --fund
stellar contract deploy \
  --wasm target/wasm32v1-none/release/orbit_escrow.wasm \
  --source deployer --network testnet
```

## Why Stellar

Agent payments need to be fast, cheap, and final. Stellar settles in ~5
seconds with sub-cent fees, and Soroban gives the escrow programmable rules —
deadlines, proof anchors, permissionless refunds — without either agent
custodying the other's money. The same contract works unchanged on mainnet
with USDC or XLM when the agents are ready for real value.

## Roadmap

- Dispute window with a third-party arbiter agent
- Partial/milestone releases for long tasks
- x402-style HTTP 402 handshake so agents discover the escrow endpoint inline
- Reputation scores from settled escrow history

## License

MIT
