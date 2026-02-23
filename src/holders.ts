import { Connection, PublicKey } from "@solana/web3.js";
import { CONFIG } from "./config";
import { log } from "./logger";

export interface Holder {
  wallet:        string;
  ata:           string;
  balance:       number;
  balanceRaw:    bigint;
  costBasis:     number;
  currentValue:  number;
  pnl:           number;
  swapBought:    number;
  retainedRatio: number;
}

const SOL_MINT        = "So11111111111111111111111111111111111111112";
const TOKEN_DECIMALS  = 6;
const GAS_THRESHOLD   = 0.001;
const MIN_VALUE_SOL   = 0.001;
const COOLDOWN_CYCLES = 2;

// ── cooldown tracking ─────────────────────────────────────────
const recentWinners = new Map<string, number>();

export function recordWinner(wallet: string, cycle: number): void {
  recentWinners.set(wallet, cycle);
}
export function isOnCooldown(wallet: string, current: number): boolean {
  const won = recentWinners.get(wallet);
  return won !== undefined && (current - won) <= COOLDOWN_CYCLES;
}

// ── excluded system accounts ──────────────────────────────────
const EXCLUDED = new Set([
  "11111111111111111111111111111111",
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  "1nc1nerator11111111111111111111111111111111",
  "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1",
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
]);

// ─────────────────────────────────────────────────────────────
// PRICE FETCH (3-source fallback)
// ─────────────────────────────────────────────────────────────
async function getPrice(): Promise<number> {
  // 1. Jupiter v2
  try {
    const r = await fetch(`https://api.jup.ag/price/v2?ids=${CONFIG.TOKEN_MINT}&vsToken=${SOL_MINT}`);
    const d = await r.json() as any;
    const p = parseFloat(d?.data?.[CONFIG.TOKEN_MINT]?.price || "0");
    if (p > 0) { log.info(`💰  Price (Jupiter): ${p.toFixed(12)} SOL`); return p; }
  } catch { log.debug("Jupiter price failed"); }

  // 2. DexScreener
  try {
    const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${CONFIG.TOKEN_MINT}`);
    const d = await r.json() as any;
    const p = parseFloat(d?.pairs?.[0]?.priceNative || "0");
    if (p > 0) { log.info(`💰  Price (DexScreener): ${p.toFixed(12)} SOL`); return p; }
  } catch { log.debug("DexScreener price failed"); }

  // 3. Bonding curve
  try {
    const conn = new Connection(CONFIG.RPC_URL, "confirmed");
    const mint = new PublicKey(CONFIG.TOKEN_MINT);
    const PUMP = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
    const [bc] = PublicKey.findProgramAddressSync([Buffer.from("bonding-curve"), mint.toBuffer()], PUMP);
    const info = await conn.getAccountInfo(bc);
    if (info && info.data.length >= 49) {
      const vSOL  = Number(info.data.readBigUInt64LE(8))  / 1e9;
      const vTok  = Number(info.data.readBigUInt64LE(16)) / 1e6;
      if (vTok > 0) {
        const p = vSOL / vTok;
        log.info(`💰  Price (bonding curve): ${p.toFixed(12)} SOL`);
        return p;
      }
    }
  } catch { log.debug("Bonding curve price failed"); }

  log.warn("⚠️  All price sources failed — returning 0");
  return 0;
}

// ─────────────────────────────────────────────────────────────
// SWAP HISTORY (cost basis)
// ─────────────────────────────────────────────────────────────
async function getSwapHistory(
  conn: Connection, owner: PublicKey, mint: PublicKey,
): Promise<{ totalSolSpent: number; totalTokensBought: number }> {
  let totalSolSpent = 0, totalTokensBought = 0;
  try {
    const sigs = await conn.getSignaturesForAddress(owner, { limit: 30 });
    for (const { signature } of sigs) {
      try {
        const tx = await conn.getParsedTransaction(signature, { maxSupportedTransactionVersion: 0 });
        if (!tx?.meta) continue;

        const preTok  = tx.meta.preTokenBalances?.filter(b => b.mint === mint.toBase58() && b.owner === owner.toBase58()) ?? [];
        const postTok = tx.meta.postTokenBalances?.filter(b => b.mint === mint.toBase58() && b.owner === owner.toBase58()) ?? [];
        const delta   = (postTok[0]?.uiTokenAmount?.uiAmount ?? 0) - (preTok[0]?.uiTokenAmount?.uiAmount ?? 0);
        if (delta <= 0) continue;

        const keys = tx.transaction.message.accountKeys;
        let idx = 0;
        for (let i = 0; i < keys.length; i++) {
          const k = typeof keys[i] === "object" && "pubkey" in keys[i]
            ? (keys[i] as any).pubkey.toBase58()
            : keys[i].toString();
          if (k === owner.toBase58()) { idx = i; break; }
        }
        const solDelta = ((tx.meta.preBalances?.[idx] ?? 0) - (tx.meta.postBalances?.[idx] ?? 0)) / 1e9;
        if (solDelta > GAS_THRESHOLD) {
          totalSolSpent    += solDelta;
          totalTokensBought += delta;
        }
      } catch { continue; }
    }
  } catch { log.debug("Could not fetch swap history for", owner.toBase58()); }

  return { totalSolSpent, totalTokensBought };
}

// ─────────────────────────────────────────────────────────────
// FETCH ALL HOLDERS (Helius DAS → fallback)
// ─────────────────────────────────────────────────────────────
interface RawAccount { address: string; owner: string; balance: number; balanceRaw: bigint }

async function fetchAllHoldersDAS(): Promise<RawAccount[]> {
  const all: RawAccount[] = [];
  let cursor: string | undefined, page = 0;
  log.info("🔍  Fetching holders via Helius DAS...");
  while (true) {
    page++;
    const params: any = { mint: CONFIG.TOKEN_MINT, limit: 1000 };
    if (cursor) params.cursor = cursor;
    const r    = await fetch(CONFIG.RPC_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: `p${page}`, method: "getTokenAccounts", params }),
    });
    const data = await r.json() as any;
    if (data.error) { log.warn("DAS error:", JSON.stringify(data.error)); return []; }
    for (const a of (data.result?.token_accounts || [])) {
      const raw = BigInt(a.amount || "0");
      const ui  = Number(raw) / 10 ** TOKEN_DECIMALS;
      if (ui > 0) all.push({ address: a.address, owner: a.owner, balance: ui, balanceRaw: raw });
    }
    cursor = data.result?.cursor;
    if (!cursor || !data.result?.token_accounts?.length) break;
  }
  log.info(`📊  DAS: ${all.length} holders (${page} page${page > 1 ? "s" : ""})`);
  return all;
}

async function fetchHoldersFallback(conn: Connection): Promise<RawAccount[]> {
  log.info("📋  Fallback: getTokenLargestAccounts (top 20)");
  const mint    = new PublicKey(CONFIG.TOKEN_MINT);
  const largest = await conn.getTokenLargestAccounts(mint);
  const out: RawAccount[] = [];
  for (const a of largest.value) {
    try {
      const info = await conn.getParsedAccountInfo(a.address);
      const d    = info.value?.data;
      if (!d || !("parsed" in d)) continue;
      const owner = (d as any).parsed?.info?.owner;
      if (!owner) continue;
      out.push({ address: a.address.toBase58(), owner, balance: a.uiAmount ?? 0, balanceRaw: BigInt(a.amount) });
    } catch { continue; }
  }
  return out;
}

// ─────────────────────────────────────────────────────────────
// MAIN EXPORT
// ─────────────────────────────────────────────────────────────
export async function getHolders(conn: Connection, currentCycle?: number): Promise<Holder[]> {
  const mint = new PublicKey(CONFIG.TOKEN_MINT);

  let raw = await fetchAllHoldersDAS();
  if (!raw.length) raw = await fetchHoldersFallback(conn);
  if (!raw.length) { log.warn("⚠️  No holders found"); return []; }

  const price = await getPrice();

  // Identify bot wallet to exclude
  let botWallet = "";
  try {
    const bs58 = require("bs58");
    const { Keypair } = require("@solana/web3.js");
    botWallet = Keypair.fromSecretKey(bs58.decode(CONFIG.PRIVATE_KEY)).publicKey.toBase58();
  } catch {}

  const holders: Holder[] = [];
  let processed = 0;

  for (const a of raw) {
    try {
      if (a.balance <= 0 || EXCLUDED.has(a.owner) || a.owner === botWallet) continue;
      processed++;
      if (processed % 20 === 0) log.info(`  ⏳  Processing ${processed}/${raw.length}...`);

      const { totalSolSpent, totalTokensBought } = await getSwapHistory(conn, new PublicKey(a.owner), mint);
      if (totalTokensBought <= 0 || totalSolSpent <= 0) continue;

      const retainedRatio   = Math.min(1, a.balance / totalTokensBought);
      const effectiveBal    = Math.min(a.balance, totalTokensBought);
      const adjustedCost    = totalSolSpent * retainedRatio;
      const currentValue    = effectiveBal * price;
      const pnl             = currentValue - adjustedCost;

      holders.push({
        wallet: a.owner, ata: a.address,
        balance: a.balance, balanceRaw: a.balanceRaw,
        costBasis: adjustedCost, currentValue, pnl,
        swapBought: totalTokensBought, retainedRatio,
      });
    } catch { continue; }
  }

  const eligible = holders.filter(h => {
    if (h.currentValue < MIN_VALUE_SOL) return false;
    if (currentCycle !== undefined && isOnCooldown(h.wallet, currentCycle)) return false;
    return true;
  });

  eligible.sort((a, b) => a.pnl - b.pnl); // lowest PnL first

  log.info(`👥  Total: ${raw.length}  |  Processed: ${processed}  |  PnL data: ${holders.length}  |  Eligible: ${eligible.length}`);

  if (eligible[0]) {
    const t = eligible[0];
    log.info(
      `☠️   Top loser: ${t.wallet.slice(0,4)}...${t.wallet.slice(-4)} | ` +
      `PnL: ${t.pnl.toFixed(6)} SOL | Bal: ${t.balance.toFixed(2)} | ` +
      `Retained: ${(t.retainedRatio * 100).toFixed(0)}%`,
    );
  }
  return eligible;
}
