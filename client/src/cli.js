#!/usr/bin/env node
// OrbitEscrow CLI — agent-to-agent task escrow on Stellar testnet.
//
//   node src/cli.js setup                 generate + fund buyer/seller agents
//   node src/cli.js create <xlm> <secs>   buyer locks payment for a task
//   node src/cli.js release <id>          buyer pays seller on proof
//   node src/cli.js refund <id>           refund an expired escrow
//   node src/cli.js status <id>           show one escrow
//   node src/cli.js demo                  full flow: lock, release, refund

import { writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keypair } from '@stellar/stellar-sdk';
import {
  EscrowClient,
  loadEnv,
  fundWithFriendbot,
  xlmBalance,
  explorerTx,
  explorerContract,
  keypairFromEnv,
} from './escrow.js';

loadEnv();
const here = dirname(fileURLToPath(import.meta.url));
const envPath = join(here, '..', '.env');

function client() {
  return new EscrowClient(process.env.CONTRACT_ID);
}

async function setup() {
  if (existsSync(envPath) && process.env.BUYER_SECRET) {
    console.log('client/.env already has agent keys; keeping them.');
    return;
  }
  const buyer = Keypair.random();
  const seller = Keypair.random();
  console.log('Funding buyer agent ', buyer.publicKey());
  await fundWithFriendbot(buyer.publicKey());
  console.log('Funding seller agent', seller.publicKey());
  await fundWithFriendbot(seller.publicKey());
  const lines = [
    '# OrbitEscrow testnet agent keys — testnet only, never commit this file.',
    `BUYER_SECRET=${buyer.secret()}`,
    `SELLER_SECRET=${seller.secret()}`,
  ];
  if (process.env.CONTRACT_ID) lines.push(`CONTRACT_ID=${process.env.CONTRACT_ID}`);
  writeFileSync(envPath, lines.join('\n') + '\n', { mode: 0o600 });
  console.log('Wrote client/.env (gitignored). Balances:');
  console.log('  buyer ', await xlmBalance(buyer.publicKey()), 'XLM');
  console.log('  seller', await xlmBalance(seller.publicKey()), 'XLM');
}

async function create(amountXlm, seconds) {
  const buyer = keypairFromEnv('BUYER_SECRET');
  const seller = keypairFromEnv('SELLER_SECRET');
  const deadline = Math.floor(Date.now() / 1000) + seconds;
  const task = `demo task ${new Date().toISOString()}`;
  const { hash, escrowId } = await client().create({
    buyer,
    sellerPublicKey: seller.publicKey(),
    amountXlm,
    deadlineUnix: deadline,
    taskText: task,
  });
  console.log(`Escrow #${escrowId} funded: ${amountXlm} XLM locked until ${new Date(deadline * 1000).toISOString()}`);
  console.log('  tx', explorerTx(hash));
  return escrowId;
}

async function release(id) {
  const buyer = keypairFromEnv('BUYER_SECRET');
  const { hash } = await client().release({
    buyer,
    escrowId: id,
    proofText: `proof of work for escrow ${id}`,
  });
  console.log(`Escrow #${id} released to seller.`);
  console.log('  tx', explorerTx(hash));
}

async function refund(id) {
  const seller = keypairFromEnv('SELLER_SECRET');
  const { hash } = await client().refund({ caller: seller, escrowId: id });
  console.log(`Escrow #${id} refunded to buyer.`);
  console.log('  tx', explorerTx(hash));
}

async function status(id) {
  const buyer = keypairFromEnv('BUYER_SECRET');
  const escrow = await client().get(buyer, id);
  console.log(`Escrow #${id}:`, JSON.stringify(escrow, null, 2));
}

async function demo() {
  const buyer = keypairFromEnv('BUYER_SECRET');
  const seller = keypairFromEnv('SELLER_SECRET');
  console.log('Contract', process.env.CONTRACT_ID);
  console.log(' ', explorerContract(process.env.CONTRACT_ID));
  console.log('Buyer ', buyer.publicKey(), await xlmBalance(buyer.publicKey()), 'XLM');
  console.log('Seller', seller.publicKey(), await xlmBalance(seller.publicKey()), 'XLM');

  console.log('\n1) Buyer agent locks 25 XLM for a task (deadline +10 min)');
  const id1 = await create(25, 600);
  await status(id1);

  console.log('\n2) Seller delivers, buyer verifies proof and releases');
  await release(id1);
  await status(id1);
  console.log('Seller balance now', await xlmBalance(seller.publicKey()), 'XLM');

  console.log('\n3) Second task: buyer locks 10 XLM, seller never delivers');
  const id2 = await create(10, 25);
  console.log('Waiting for the deadline to pass...');
  await new Promise((r) => setTimeout(r, 30_000));
  await refund(id2);
  await status(id2);
  console.log('Buyer balance now', await xlmBalance(buyer.publicKey()), 'XLM');
  console.log('\nDemo complete: lock, release, and refund all settled on testnet.');
}

const [cmd, a, b] = process.argv.slice(2);
try {
  if (cmd === 'setup') await setup();
  else if (cmd === 'create') await create(Number(a ?? 25), Number(b ?? 600));
  else if (cmd === 'release') await release(Number(a));
  else if (cmd === 'refund') await refund(Number(a));
  else if (cmd === 'status') await status(Number(a));
  else if (cmd === 'demo') await demo();
  else {
    console.log('Usage: node src/cli.js setup|create <xlm> <secs>|release <id>|refund <id>|status <id>|demo');
    process.exit(1);
  }
} catch (err) {
  console.error('Error:', err.message);
  process.exit(1);
}
