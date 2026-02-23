// @ts-nocheck
import { Connection, Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { CONFIG, validate } from "./config";
import { log } from "./logger";
import { getHolders, recordWinner } from "./holders";
import { claimFees } from "./fees";
import { buyTokens } from "./swap";
import { distribute, getDecimals } from "./distribute";
import { startAPI, stats, updateHolders } from "./api";

// ─────────────────────────────────────────────────────────────
// GLOBAL STATE
// ─────────────────────────────────────────────────────────────
let cycleCount = 0;

// ─────────────────────────────────────────────────────────────
// SINGLE CYCLE
// ─────────────────────────────────────────────────────────────
async function runCycle(conn: Connection, payer: Keypair): Promise<void> {
  cycleCount++;
  const sep = "═".repeat(62);
  console.log(`\n\x1b[90m${sep}\x1b[0m`);
  log.info(`🔄  CYCLE #${cycleCount}`);
  console.log(`\x1b[90m${sep}\x1b[0m\n`);

  try {
    // ── STEP 1: Find the biggest loser ─────────────────────────
    log.info("STEP 1 — Finding holder with biggest unrealized loss...");
    const holders = await getHolders(conn, cycleCount);
    updateHolders(holders);

    if (!holders.length) {
      log.warn("⚠️  No eligible holders found — skipping cycle.");
      return;
    }

    const loser = holders[0]; // sorted ascending PnL

    if (loser.pnl >= 0) {
      log.info("🎉  Everyone is in profit — no losers to reward. Skipping.");
      return;
    }

    log.info(`\n  ☠️   TOP LOSER: ${loser.wallet}`);
    log.info(`       Unrealized Loss : ${loser.pnl.toFixed(6)} SOL`);
    log.info(`       Cost Basis      : ${loser.costBasis.toFixed(6)} SOL`);
    log.info(`       Current Value   : ${loser.currentValue.toFixed(6)} SOL`);
    log.info(`       Balance         : ${loser.balance.toFixed(2)} $CRABSTAR\n`);

    // ── STEP 2: Claim fees ─────────────────────────────────────
    log.info("STEP 2 — Claiming creator fees...");
    const solAvailable = await claimFees(conn, payer);
    if (solAvailable <= 0) {
      log.warn("⚠️  No fees available — skipping cycle.");
      return;
    }

    // ── STEP 3: Buyback $CRABSTAR ──────────────────────────────
    log.info("STEP 3 — Buying $CRABSTAR with creator fees...");
    const tokensReceived = await buyTokens(conn, payer, solAvailable);
    if (tokensReceived === 0n) {
      log.error("❌  Swap returned 0 tokens — aborting cycle.");
      return;
    }

    // ── STEP 4: Distribute — 50% loser / 50% burn ─────────────
    log.info("STEP 4 — 50% airdrop to loser + 50% SPL burn...");
    const decimals = await getDecimals(conn);
    const { txSend, txBurn } = await distribute(
      conn, payer, loser.wallet, tokensReceived, decimals,
    );

    const half = Number(tokensReceived / 2n) / 10 ** decimals;

    // Mark winner for cooldown
    recordWinner(loser.wallet, cycleCount);

    // ── Summary ────────────────────────────────────────────────
    console.log("");
    log.ok(sep);
    log.ok("✅  CYCLE COMPLETE");
    log.ok(sep);
    log.ok(`🎯  Recipient      : ${loser.wallet}`);
    log.ok(`💸  Loser PnL      : ${loser.pnl.toFixed(6)} SOL`);
    log.ok(`💵  SOL used       : ${solAvailable.toFixed(6)} SOL`);
    log.ok(`📤  Airdropped     : ${half.toFixed(2)} $CRABSTAR`);
    log.ok(`🔥  Burned         : ${half.toFixed(2)} $CRABSTAR`);
    log.ok(`📜  Send TX        : ${txSend}`);
    log.ok(`📜  Burn TX        : ${txBurn}`);
    log.ok(sep);

    // Update API state
    stats.totalCycles       = cycleCount;
    stats.totalDistributed += half;
    stats.totalBurned      += half;
    stats.totalSolUsed     += solAvailable;
    stats.lastRecipient     = {
      wallet: loser.wallet, amount: half, pnl: loser.pnl,
      txSend, txBurn, timestamp: new Date().toISOString(),
    };
    stats.recentDistributions.push({
      cycle: cycleCount, recipient: loser.wallet,
      amount: half, pnl: loser.pnl, solUsed: solAvailable,
      txSend, txBurn, timestamp: new Date().toISOString(),
    });
    if (stats.recentDistributions.length > 50) stats.recentDistributions.shift();

    // Emit structured event (useful for external log parsers)
    console.log(`\n[EVENT] ${JSON.stringify({
      type: "distribution", cycle: cycleCount,
      recipient: loser.wallet, loserPnl: loser.pnl,
      solUsed: solAvailable, tokensSent: half, tokensBurned: half,
      txSend, txBurn, timestamp: new Date().toISOString(),
    })}\n`);

  } catch (err) {
    log.error("❌  Cycle error:", err instanceof Error ? err.message : err);
    if (err instanceof Error && err.stack) log.debug("Stack:", err.stack);
  }
}

// ─────────────────────────────────────────────────────────────
// INTERVAL WITH JITTER
// ─────────────────────────────────────────────────────────────
function nextInterval(): number {
  const base   = CONFIG.INTERVAL_SEC * 1000;
  const jitter = CONFIG.JITTER_SEC   * 1000;
  return base + Math.floor(Math.random() * jitter * 2) - jitter;
}

// ─────────────────────────────────────────────────────────────
// MAIN
// ─────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  console.log(`\x1b[31m
  ██████╗██████╗  █████╗ ██████╗ ███████╗████████╗ █████╗ ██████╗
 ██╔════╝██╔══██╗██╔══██╗██╔══██╗██╔════╝╚══██╔══╝██╔══██╗██╔══██╗
 ██║     ██████╔╝███████║██████╔╝███████╗   ██║   ███████║██████╔╝
 ██║     ██╔══██╗██╔══██║██╔══██╗╚════██║   ██║   ██╔══██║██╔══██╗
 ╚██████╗██║  ██║██║  ██║██████╔╝███████║   ██║   ██║  ██║██║  ██║
  ╚═════╝╚═╝  ╚═╝╚═╝  ╚═╝╚═════╝ ╚══════╝   ╚═╝   ╚═╝  ╚═╝╚═╝  ╚═╝
\x1b[90m
  WILDE — Redistribution Bot v1.0
  50% fees → Top Loser  |  50% → Buyback & Burn
  "Pain is rewarded. Supply shrinks. Forever."
\x1b[0m`);

  // Validate config
  try { validate(); log.ok("✅  Config OK"); }
  catch (err) {
    log.error("Config error:", err instanceof Error ? err.message : err);
    process.exit(1);
  }

  // Setup connection
  const conn = new Connection(CONFIG.RPC_URL, {
    commitment: "confirmed",
    confirmTransactionInitialTimeout: 60_000,
  });
  log.info(`🌐  RPC: ${CONFIG.RPC_URL}`);

  // Load wallet
  const payer = Keypair.fromSecretKey(bs58.decode(CONFIG.PRIVATE_KEY));
  log.info(`👛  Bot wallet: ${payer.publicKey.toBase58()}`);

  const bal = await conn.getBalance(payer.publicKey);
  log.info(`💰  Balance: ${(bal / 1e9).toFixed(6)} SOL`);
  if (bal < 5_000_000) {
    log.error("❌  Wallet balance too low — fund with at least 0.01 SOL");
    process.exit(1);
  }

  log.info(`🪙  Token:    $CRABSTAR (${CONFIG.TOKEN_MINT})`);
  log.info(`⏱️   Interval: ${CONFIG.INTERVAL_SEC}s ± ${CONFIG.JITTER_SEC}s`);
  log.info(`🔥  Burn:     ${CONFIG.BURN_METHOD}`);
  console.log("");

  // Start REST API
  startAPI();

  // First cycle immediately
  await runCycle(conn, payer);

  // Schedule loop
  function schedule() {
    const ms = nextInterval();
    log.info(`⏳  Next cycle in ${(ms / 1000).toFixed(1)}s`);
    setTimeout(async () => { await runCycle(conn, payer); schedule(); }, ms);
  }
  schedule();

  // Graceful shutdown
  process.on("SIGINT", () => {
    console.log("");
    log.warn("🛑  Shutting down...");
    log.info(`📊  Total cycles: ${cycleCount}`);
    console.log("");
    process.exit(0);
  });
}

main().catch(err => {
  log.error("❌  Fatal:", err);
  process.exit(1);
});
