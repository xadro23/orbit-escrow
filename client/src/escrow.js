// OrbitEscrow agent client — talks to the Soroban escrow contract on
// Stellar testnet. Buyer and seller are autonomous agents holding their own
// keypairs; the contract holds the money between task assignment and proof.

import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  rpc,
  Contract,
  TransactionBuilder,
  Networks,
  Keypair,
  Address,
  Asset,
  BASE_FEE,
  nativeToScVal,
  scValToNative,
} from '@stellar/stellar-sdk';

export const RPC_URL = process.env.RPC_URL ?? 'https://soroban-testnet.stellar.org';
export const HORIZON_URL = process.env.HORIZON_URL ?? 'https://horizon-testnet.stellar.org';
export const NETWORK = Networks.TESTNET;
export const STROOPS_PER_XLM = 10_000_000n;

const here = dirname(fileURLToPath(import.meta.url));

/** Load KEY=value pairs from client/.env (never committed) into process.env. */
export function loadEnv() {
  const path = join(here, '..', '.env');
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].trim();
  }
}

export function sha256(text) {
  return createHash('sha256').update(text).digest();
}

export function explorerTx(hash) {
  return `https://stellar.expert/explorer/testnet/tx/${hash}`;
}

export function explorerContract(id) {
  return `https://stellar.expert/explorer/testnet/contract/${id}`;
}

/** Native XLM Stellar Asset Contract id on testnet. */
export function nativeTokenId() {
  return process.env.TOKEN_ID ?? Asset.native().contractId(NETWORK);
}

export async function fundWithFriendbot(publicKey) {
  const res = await fetch(`https://friendbot.stellar.org/?addr=${publicKey}`);
  if (!res.ok) throw new Error(`Friendbot failed: HTTP ${res.status}`);
  return res.json();
}

export async function xlmBalance(publicKey) {
  const res = await fetch(`${HORIZON_URL}/accounts/${publicKey}`);
  if (!res.ok) throw new Error(`Horizon account lookup failed: HTTP ${res.status}`);
  const account = await res.json();
  const native = account.balances.find((b) => b.asset_type === 'native');
  return native ? native.balance : '0';
}

export class EscrowClient {
  constructor(contractId) {
    if (!contractId) throw new Error('CONTRACT_ID is not set (client/.env)');
    this.contractId = contractId;
    this.contract = new Contract(contractId);
    this.server = new rpc.Server(RPC_URL);
  }

  /** Simulate a read-only contract call and return the decoded value. */
  async read(sourceKeypair, method, ...args) {
    const account = await this.server.getAccount(sourceKeypair.publicKey());
    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK })
      .addOperation(this.contract.call(method, ...args))
      .setTimeout(60)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      throw new Error(`Simulation failed for ${method}: ${sim.error}`);
    }
    return scValToNative(sim.result.retval);
  }

  /** Submit a state-changing contract call; returns { hash, value }. */
  async invoke(sourceKeypair, method, ...args) {
    const account = await this.server.getAccount(sourceKeypair.publicKey());
    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK })
      .addOperation(this.contract.call(method, ...args))
      .setTimeout(60)
      .build();
    const prepared = await this.server.prepareTransaction(tx);
    prepared.sign(sourceKeypair);
    const sent = await this.server.sendTransaction(prepared);
    if (sent.status === 'ERROR') {
      throw new Error(`Send failed for ${method}: ${JSON.stringify(sent.errorResult)}`);
    }
    // Poll until the transaction lands.
    let result = await this.server.getTransaction(sent.hash);
    for (let i = 0; i < 30 && result.status === 'NOT_FOUND'; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      result = await this.server.getTransaction(sent.hash);
    }
    if (result.status !== 'SUCCESS') {
      throw new Error(`Transaction ${method} ended with status ${result.status}`);
    }
    return {
      hash: sent.hash,
      value: result.returnValue ? scValToNative(result.returnValue) : null,
    };
  }

  /** Buyer locks `amountXlm` for `sellerPublicKey` until `deadlineUnix`. */
  async create({ buyer, sellerPublicKey, amountXlm, deadlineUnix, taskText }) {
    const amount = BigInt(Math.round(amountXlm * Number(STROOPS_PER_XLM)));
    const { hash, value } = await this.invoke(
      buyer,
      'create',
      new Address(buyer.publicKey()).toScVal(),
      new Address(sellerPublicKey).toScVal(),
      new Address(nativeTokenId()).toScVal(),
      nativeToScVal(amount, { type: 'i128' }),
      nativeToScVal(BigInt(deadlineUnix), { type: 'u64' }),
      nativeToScVal(sha256(taskText), { type: 'bytes' }),
    );
    return { hash, escrowId: Number(value) };
  }

  /** Buyer releases payment after verifying the seller's proof. */
  async release({ buyer, escrowId, proofText }) {
    const { hash } = await this.invoke(
      buyer,
      'release',
      nativeToScVal(BigInt(escrowId), { type: 'u64' }),
      nativeToScVal(sha256(proofText), { type: 'bytes' }),
    );
    return { hash };
  }

  /** Anyone refunds an expired, unreleased escrow back to the buyer. */
  async refund({ caller, escrowId }) {
    const { hash } = await this.invoke(
      caller,
      'refund',
      nativeToScVal(BigInt(escrowId), { type: 'u64' }),
    );
    return { hash };
  }

  async get(sourceKeypair, escrowId) {
    const raw = await this.read(
      sourceKeypair,
      'get',
      nativeToScVal(BigInt(escrowId), { type: 'u64' }),
    );
    return normalizeEscrow(raw);
  }

  async count(sourceKeypair) {
    return Number(await this.read(sourceKeypair, 'count'));
  }
}

function normalizeEscrow(raw) {
  const status = Array.isArray(raw.status) ? raw.status[0] : raw.status;
  return {
    buyer: raw.buyer,
    seller: raw.seller,
    token: raw.token,
    amountStroops: raw.amount.toString(),
    amountXlm: Number(raw.amount) / Number(STROOPS_PER_XLM),
    deadline: Number(raw.deadline),
    taskHash: Buffer.from(raw.task_hash).toString('hex'),
    proofHash: raw.proof_hash ? Buffer.from(raw.proof_hash).toString('hex') : null,
    status,
  };
}

export function keypairFromEnv(name) {
  const secret = process.env[name];
  if (!secret) throw new Error(`${name} is not set (run: node src/cli.js setup)`);
  return Keypair.fromSecret(secret);
}
