import {
  Connection, Keypair, PublicKey,
  Transaction, TransactionInstruction,
  SystemProgram, LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import { CONFIG } from "./config";
import { log } from "./logger";

const RESERVE_SOL = 0.01; // keep this much for gas

// ─── pump.fun constants ───────────────────────────────────────
const PUMP_PROGRAM        = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
const PUMP_GLOBAL         = new PublicKey("4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf");
const PUMP_EVENT_AUTHORITY= new PublicKey("Ce6TQqeHC9p8KetsN6JsjHK7UTZk7nasjjnr7XxXp9F1");
const PUMP_FEE_RECIPIENT  = new PublicKey("CebN5WGQ4jvEPvsVU4EoHEpgzq1VV7AbicfhtW4xC9iM");
const TOKEN_PROGRAM       = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM         = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

function getBondingCurvePDA(mint: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("bonding-curve"), mint.toBuffer()],
    PUMP_PROGRAM
  );
}

function getAssocBondingCurvePDA(mint: PublicKey, bc: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [bc.toBuffer(), TOKEN_PROGRAM.toBuffer(), mint.toBuffer()],
    ATA_PROGRAM
  );
}

async function isOnBondingCurve(conn: Connection, mint: PublicKey): Promise<boolean> {
  try {
    const [pda] = getBondingCurvePDA(mint);
    const info = await conn.getAccountInfo(pda);
    return !!(info && info.data.length > 0);
  } catch {
    return false;
  }
}

async function withdrawPumpFunFees(conn: Connection, payer: Keypair, mint: PublicKey): Promise<number> {
  try {
    log.info("💰  Withdrawing fees from pump.fun bonding curve...");

    const [bc]  = getBondingCurvePDA(mint);
    const [abc] = getAssocBondingCurvePDA(mint, bc);

    const bcInfo = await conn.getAccountInfo(bc);
    if (!bcInfo) { log.warn("⚠️  Bonding curve account not found"); return 0; }

    const bcSol = bcInfo.lamports / LAMPORTS_PER_SOL;
    log.info(`📊  Bonding curve balance: ${bcSol.toFixed(6)} SOL`);
    if (bcSol < 0.001) { log.info("💭  No significant fees to withdraw"); return 0; }

    // withdraw discriminator
    const data = Buffer.from([183, 18, 70, 156, 148, 109, 161, 34]);

    const keys = [
      { pubkey: PUMP_GLOBAL,          isSigner: false, isWritable: false },
      { pubkey: bc,                   isSigner: false, isWritable: true  },
      { pubkey: abc,                  isSigner: false, isWritable: true  },
      { pubkey: mint,                 isSigner: false, isWritable: false },
      { pubkey: payer.publicKey,      isSigner: true,  isWritable: true  },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM,        isSigner: false, isWritable: false },
      { pubkey: PUMP_FEE_RECIPIENT,   isSigner: false, isWritable: true  },
      { pubkey: PUMP_EVENT_AUTHORITY, isSigner: false, isWritable: false },
      { pubkey: PUMP_PROGRAM,         isSigner: false, isWritable: false },
    ];

    const ix = new TransactionInstruction({ keys, programId: PUMP_PROGRAM, data });
    const tx = new Transaction().add(ix);

    const sig = await conn.sendTransaction(tx, [payer], {
      skipPreflight: false, preflightCommitment: "confirmed",
    });

    const bh = await conn.getLatestBlockhash();
    await conn.confirmTransaction({ signature: sig, ...bh }, "confirmed");
    log.ok(`✅  Fees withdrawn — TX: ${sig}`);

    const newBal = await conn.getBalance(payer.publicKey);
    return Math.max(0, newBal / LAMPORTS_PER_SOL - RESERVE_SOL);
  } catch (err) {
    log.warn("⚠️  Bonding curve withdraw failed:", err instanceof Error ? err.message : err);
    return 0;
  }
}

/**
 * Claim creator fees.
 * - Token still on bonding curve → withdraw from pump.fun PDA
 * - Token migrated to Raydium   → fees land directly in wallet
 * Returns available SOL for buyback (0 if below threshold).
 */
export async function claimFees(conn: Connection, payer: Keypair): Promise<number> {
  log.info("💵  Checking available creator fees...");
  const mint = new PublicKey(CONFIG.TOKEN_MINT);

  if (await isOnBondingCurve(conn, mint)) {
    log.info("🔗  Token on pump.fun bonding curve");
    return withdrawPumpFunFees(conn, payer, mint);
  }

  log.info("🌊  Token migrated — fees go directly to wallet");
  const bal    = await conn.getBalance(payer.publicKey);
  const balSOL = bal / LAMPORTS_PER_SOL;
  const avail  = Math.max(0, balSOL - RESERVE_SOL);

  log.info(`💼  Wallet: ${balSOL.toFixed(6)} SOL  |  Available: ${avail.toFixed(6)} SOL`);

  if (avail < CONFIG.MIN_FEE_SOL) {
    log.warn(`⚠️   Below threshold (${CONFIG.MIN_FEE_SOL} SOL) — skipping cycle`);
    return 0;
  }
  return avail;
}
