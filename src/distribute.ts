import {
  Connection, Keypair, PublicKey,
  Transaction, sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  getAssociatedTokenAddress,
  createAssociatedTokenAccountInstruction,
  createTransferInstruction,
  createBurnInstruction,
  getAccount,
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { CONFIG } from "./config";
import { log } from "./logger";

export async function getDecimals(conn: Connection): Promise<number> {
  try {
    const info = await conn.getParsedAccountInfo(new PublicKey(CONFIG.TOKEN_MINT));
    const data = info.value?.data;
    if (data && "parsed" in data) return data.parsed?.info?.decimals ?? 6;
    return 6;
  } catch {
    log.warn("Could not fetch decimals — defaulting to 6");
    return 6;
  }
}

/**
 * Distribute tokens after buyback:
 *   50% → top loser wallet
 *   50% → burned (reduces supply)
 *
 * @returns txSend and txBurn signatures
 */
export async function distribute(
  conn: Connection,
  payer: Keypair,
  recipientWallet: string,
  totalRaw: bigint,
  decimals: number,
): Promise<{ txSend: string; txBurn: string }> {

  const mint      = new PublicKey(CONFIG.TOKEN_MINT);
  const recipient = new PublicKey(recipientWallet);

  // 50 / 50 split — no rounding loss
  const toSend = totalRaw / 2n;
  const toBurn = totalRaw - toSend;

  const uiSend = Number(toSend) / 10 ** decimals;
  const uiBurn = Number(toBurn) / 10 ** decimals;

  log.info("📦  Distribution plan:");
  log.info(`   ➜  Send  ${uiSend.toFixed(2)} $CRABSTAR → ${recipientWallet.slice(0,4)}...${recipientWallet.slice(-4)} (top loser)`);
  log.info(`   ➜  Burn  ${uiBurn.toFixed(2)} $CRABSTAR 🔥`);

  // ── Source ATA (bot wallet) ───────────────────────────────────
  const srcATA = await getAssociatedTokenAddress(
    mint, payer.publicKey, false,
    TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
  );

  // ── Destination ATA (loser wallet) ───────────────────────────
  const dstATA = await getAssociatedTokenAddress(
    mint, recipient, false,
    TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
  );

  // ── STEP 1: Send 50% to loser ─────────────────────────────────
  const tx1 = new Transaction();

  try {
    await getAccount(conn, dstATA, "confirmed", TOKEN_PROGRAM_ID);
  } catch {
    log.info("   Creating recipient token account...");
    tx1.add(createAssociatedTokenAccountInstruction(
      payer.publicKey, dstATA, recipient, mint,
      TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
    ));
  }

  tx1.add(createTransferInstruction(
    srcATA, dstATA, payer.publicKey, toSend, [], TOKEN_PROGRAM_ID,
  ));

  log.info("📤  Sending 50% to loser...");
  const txSend = await sendAndConfirmTransaction(conn, tx1, [payer], { commitment: "confirmed" });
  log.ok(`✅  Sent — TX: ${txSend}`);
  log.ok(`🔗  https://solscan.io/tx/${txSend}`);

  // ── STEP 2: Burn 50% ──────────────────────────────────────────
  let txBurn: string;

  if (CONFIG.BURN_METHOD === "dead_wallet") {
    const dead    = new PublicKey(CONFIG.DEAD_WALLET);
    const deadATA = await getAssociatedTokenAddress(
      mint, dead, true, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
    );
    const tx2 = new Transaction();
    try {
      await getAccount(conn, deadATA, "confirmed", TOKEN_PROGRAM_ID);
    } catch {
      tx2.add(createAssociatedTokenAccountInstruction(
        payer.publicKey, deadATA, dead, mint,
        TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
      ));
    }
    tx2.add(createTransferInstruction(
      srcATA, deadATA, payer.publicKey, toBurn, [], TOKEN_PROGRAM_ID,
    ));
    log.info("🔥  Sending 50% to dead wallet...");
    txBurn = await sendAndConfirmTransaction(conn, tx2, [payer], { commitment: "confirmed" });
  } else {
    // SPL burn — actually reduces supply ✅
    const tx2 = new Transaction().add(
      createBurnInstruction(srcATA, mint, payer.publicKey, toBurn, [], TOKEN_PROGRAM_ID),
    );
    log.info("🔥  Burning 50% via SPL burn...");
    txBurn = await sendAndConfirmTransaction(conn, tx2, [payer], { commitment: "confirmed" });
  }

  log.ok(`✅  Burned — TX: ${txBurn}`);
  log.ok(`🔗  https://solscan.io/tx/${txBurn}`);

  return { txSend, txBurn };
}
