import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  SystemProgram,
  LAMPORTS_PER_SOL,
  SYSVAR_RENT_PUBKEY,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  getAssociatedTokenAddress,
  createAssociatedTokenAccountInstruction,
  getAccount,
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { CONFIG } from "./config";
import { log } from "./logger";

// ─────────────────────────────────────────────────────────────
// PUMP.FUN CONSTANTS
// ─────────────────────────────────────────────────────────────
const PUMP_PROGRAM         = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
const PUMP_GLOBAL          = new PublicKey("4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf");
const PUMP_FEE_RECIPIENT   = new PublicKey("CebN5WGQ4jvEPvsVU4EoHEpgzq1VV7AbicfhtW4xC9iM");
const PUMP_EVENT_AUTHORITY = new PublicKey("Ce6TQqeHC9p8KetsN6JsjHK7UTZk7nasjjnr7XxXp9F1");

// buy instruction discriminator: sha256("global:buy")[0..8]
const BUY_DISCRIMINATOR = Buffer.from([102, 6, 61, 18, 1, 218, 235, 234]);

// Slippage: 3%
const SLIPPAGE_BPS = 300;

// ─────────────────────────────────────────────────────────────
// BONDING CURVE PDAS
// ─────────────────────────────────────────────────────────────
function getBondingCurvePDA(mint: PublicKey): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from("bonding-curve"), mint.toBuffer()],
    PUMP_PROGRAM
  );
  return pda;
}

function getAssocBondingCurvePDA(mint: PublicKey, bondingCurve: PublicKey): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [bondingCurve.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID
  );
  return pda;
}

// ─────────────────────────────────────────────────────────────
// BONDING CURVE STATE (layout after 8-byte Anchor discriminator)
// ─────────────────────────────────────────────────────────────
interface BCState {
  virtualTokenReserves: bigint;
  virtualSolReserves:   bigint;
  realTokenReserves:    bigint;
  realSolReserves:      bigint;
  tokenTotalSupply:     bigint;
  complete:             boolean;
}

async function getBCState(conn: Connection, bc: PublicKey): Promise<BCState> {
  const info = await conn.getAccountInfo(bc);
  if (!info || info.data.length < 49) throw new Error("Bonding curve account not found or invalid");
  const d = info.data;
  return {
    virtualTokenReserves: d.readBigUInt64LE(8),
    virtualSolReserves:   d.readBigUInt64LE(16),
    realTokenReserves:    d.readBigUInt64LE(24),
    realSolReserves:      d.readBigUInt64LE(32),
    tokenTotalSupply:     d.readBigUInt64LE(40),
    complete:             d[48] === 1,
  };
}

// ─────────────────────────────────────────────────────────────
// CONSTANT-PRODUCT PRICE CALCULATION
// tokens_out = (vTokenReserves * solIn) / (vSolReserves + solIn)
// ─────────────────────────────────────────────────────────────
function calcTokensOut(state: BCState, solLamports: bigint): bigint {
  return (state.virtualTokenReserves * solLamports) / (state.virtualSolReserves + solLamports);
}

// ─────────────────────────────────────────────────────────────
// BUILD BUY INSTRUCTION
// data layout: discriminator(8) | tokenAmount(8 u64le) | maxSolCost(8 u64le)
// ─────────────────────────────────────────────────────────────
function buildBuyIx(
  mint: PublicKey, bc: PublicKey, abc: PublicKey,
  userATA: PublicKey, buyer: PublicKey,
  tokenAmount: bigint, maxSolCost: bigint,
): TransactionInstruction {
  const data = Buffer.alloc(24);
  BUY_DISCRIMINATOR.copy(data, 0);
  data.writeBigUInt64LE(tokenAmount, 8);
  data.writeBigUInt64LE(maxSolCost,  16);

  return new TransactionInstruction({
    programId: PUMP_PROGRAM,
    data,
    keys: [
      { pubkey: PUMP_GLOBAL,              isSigner: false, isWritable: false },
      { pubkey: PUMP_FEE_RECIPIENT,       isSigner: false, isWritable: true  },
      { pubkey: mint,                     isSigner: false, isWritable: false },
      { pubkey: bc,                       isSigner: false, isWritable: true  },
      { pubkey: abc,                      isSigner: false, isWritable: true  },
      { pubkey: userATA,                  isSigner: false, isWritable: true  },
      { pubkey: buyer,                    isSigner: true,  isWritable: true  },
      { pubkey: SystemProgram.programId,  isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID,         isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY,       isSigner: false, isWritable: false },
      { pubkey: PUMP_EVENT_AUTHORITY,     isSigner: false, isWritable: false },
      { pubkey: PUMP_PROGRAM,             isSigner: false, isWritable: false },
    ],
  });
}

// ─────────────────────────────────────────────────────────────
// MAIN EXPORT
// ─────────────────────────────────────────────────────────────
/**
 * Buy $CRABSTAR via pump.fun bonding curve swap.
 * @returns Raw token amount received (bigint)
 */
export async function buyTokens(
  conn: Connection,
  payer: Keypair,
  solAmount: number,
): Promise<bigint> {
  const mint        = new PublicKey(CONFIG.TOKEN_MINT);
  const solLamports = BigInt(Math.floor(solAmount * LAMPORTS_PER_SOL));

  log.info(`🔄  Buying $CRABSTAR via pump.fun — ${solAmount.toFixed(6)} SOL`);

  // ── 1. Read bonding curve state ───────────────────────────────
  const bc  = getBondingCurvePDA(mint);
  const abc = getAssocBondingCurvePDA(mint, bc);
  const state = await getBCState(conn, bc);

  if (state.complete) {
    throw new Error("Bonding curve is complete — token has migrated off pump.fun. Cannot swap.");
  }

  log.debug(`BC: vTokenRes=${state.virtualTokenReserves}  vSolRes=${state.virtualSolReserves}`);

  // ── 2. Calculate amounts with slippage ────────────────────────
  const expectedTokens = calcTokensOut(state, solLamports);
  if (expectedTokens === 0n) throw new Error("Zero token output — check liquidity");

  //  minTokens = expectedTokens * (1 - slippage)  → passed as `amount`
  //  maxSolCost = solLamports * (1 + slippage)     → passed as `maxSolCost`
  const minTokens  = (expectedTokens * BigInt(10_000 - SLIPPAGE_BPS)) / 10_000n;
  const maxSolCost = solLamports + (solLamports * BigInt(SLIPPAGE_BPS)) / 10_000n;

  log.info(`📊  Expected ~${(Number(expectedTokens) / 1e6).toFixed(2)} tokens`);
  log.info(`📊  Min tokens (${SLIPPAGE_BPS / 100}% slippage): ${(Number(minTokens) / 1e6).toFixed(2)}`);
  log.info(`📊  Max SOL cost: ${(Number(maxSolCost) / LAMPORTS_PER_SOL).toFixed(6)}`);

  // ── 3. Build transaction ──────────────────────────────────────
  const userATA = await getAssociatedTokenAddress(
    mint, payer.publicKey, false,
    TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
  );

  const tx = new Transaction();

  // Create ATA if needed
  try {
    await getAccount(conn, userATA, "confirmed", TOKEN_PROGRAM_ID);
    log.debug("Buyer ATA exists");
  } catch {
    log.info("Creating buyer ATA...");
    tx.add(createAssociatedTokenAccountInstruction(
      payer.publicKey, userATA, payer.publicKey, mint,
      TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
    ));
  }

  // Pump.fun buy
  tx.add(buildBuyIx(mint, bc, abc, userATA, payer.publicKey, minTokens, maxSolCost));

  // ── 4. Send & confirm ─────────────────────────────────────────
  log.info("📤  Sending pump.fun buy tx...");
  const sig = await sendAndConfirmTransaction(conn, tx, [payer], {
    commitment: "confirmed",
    preflightCommitment: "confirmed",
  });

  log.ok(`✅  Pump.fun buy confirmed — ${sig}`);
  log.ok(`🔗  https://solscan.io/tx/${sig}`);

  // ── 5. Return actual received amount ──────────────────────────
  try {
    const ata = await getAccount(conn, userATA, "confirmed", TOKEN_PROGRAM_ID);
    log.ok(`💰  Received: ${(Number(ata.amount) / 1e6).toFixed(2)} $CRABSTAR`);
    return ata.amount;
  } catch {
    log.warn("Could not read ATA post-swap — using estimated amount");
    return minTokens;
  }
}
