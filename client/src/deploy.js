#!/usr/bin/env node
// Deploy OrbitEscrow to Stellar testnet with the JS SDK.
// Generates (or reuses) a deployer agent, funds it via Friendbot, uploads the
// compiled WASM, creates the contract, and records CONTRACT_ID in client/.env.
//
//   stellar contract build        # produces the .wasm first
//   node src/deploy.js

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  rpc,
  Operation,
  TransactionBuilder,
  Networks,
  Keypair,
  Address,
  BASE_FEE,
  scValToNative,
} from '@stellar/stellar-sdk';
import { loadEnv, fundWithFriendbot, xlmBalance, sha256, explorerTx, explorerContract, RPC_URL } from './escrow.js';

loadEnv();
const here = dirname(fileURLToPath(import.meta.url));
const envPath = join(here, '..', '.env');
const wasmPath = join(here, '..', '..', 'target', 'wasm32v1-none', 'release', 'orbit_escrow.wasm');

const server = new rpc.Server(RPC_URL);

async function submit(keypair, operation, label) {
  const account = await server.getAccount(keypair.publicKey());
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(operation)
    .setTimeout(120)
    .build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(keypair);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === 'ERROR') throw new Error(`${label} send failed: ${JSON.stringify(sent.errorResult)}`);
  let result = await server.getTransaction(sent.hash);
  for (let i = 0; i < 40 && result.status === 'NOT_FOUND'; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    result = await server.getTransaction(sent.hash);
  }
  if (result.status !== 'SUCCESS') throw new Error(`${label} ended with status ${result.status}`);
  console.log(`${label} tx`, explorerTx(sent.hash));
  return { hash: sent.hash, returnValue: result.returnValue };
}

function upsertEnv(pairs) {
  let lines = existsSync(envPath) ? readFileSync(envPath, 'utf8').split('\n').filter(Boolean) : [];
  for (const [key, value] of Object.entries(pairs)) {
    lines = lines.filter((l) => !l.startsWith(`${key}=`));
    lines.push(`${key}=${value}`);
  }
  writeFileSync(envPath, lines.join('\n') + '\n', { mode: 0o600 });
}

const deployer = process.env.DEPLOYER_SECRET
  ? Keypair.fromSecret(process.env.DEPLOYER_SECRET)
  : Keypair.random();
console.log('Deployer', deployer.publicKey());

let balance;
try {
  balance = Number(await xlmBalance(deployer.publicKey()));
} catch {
  balance = 0;
}
if (balance < 100) {
  console.log('Funding deployer via Friendbot...');
  await fundWithFriendbot(deployer.publicKey());
  balance = Number(await xlmBalance(deployer.publicKey()));
}
console.log('Deployer balance', balance, 'XLM');

const wasm = readFileSync(wasmPath);
console.log(`Uploading WASM (${wasm.length} bytes)...`);
const upload = await submit(deployer, Operation.uploadContractWasm({ wasm }), 'upload');
const wasmHash = scValToNative(upload.returnValue);
console.log('WASM hash', Buffer.from(wasmHash).toString('hex'));

console.log('Creating contract instance...');
const create = await submit(
  deployer,
  Operation.createCustomContract({
    address: new Address(deployer.publicKey()),
    wasmHash,
    salt: sha256('orbit-escrow-v1'),
  }),
  'deploy',
);
const contractId = Address.fromScVal(create.returnValue).toString();
console.log('CONTRACT_ID', contractId);
console.log('Explorer   ', explorerContract(contractId));

upsertEnv({ DEPLOYER_SECRET: deployer.secret(), CONTRACT_ID: contractId });
console.log('Saved DEPLOYER_SECRET and CONTRACT_ID to client/.env (gitignored).');
