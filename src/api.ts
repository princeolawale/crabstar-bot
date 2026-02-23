import express from "express";
import cors from "cors";
import { log } from "./logger";
import { CONFIG } from "./config";
import { Holder } from "./holders";

const app = express();
app.use(cors());
app.use(express.json());

// ─────────────────────────────────────────────────────────────
// GLOBAL STATE  (updated each cycle from index.ts)
// ─────────────────────────────────────────────────────────────
export const stats = {
  totalCycles:      0,
  totalDistributed: 0,   // UI amount of $CRABSTAR sent to losers
  totalBurned:      0,   // UI amount of $CRABSTAR burned
  totalSolUsed:     0,
  lastRecipient: null as {
    wallet:    string;
    amount:    number;
    pnl:       number;
    txSend:    string;
    txBurn:    string;
    timestamp: string;
  } | null,
  recentDistributions: [] as Array<{
    cycle:     number;
    recipient: string;
    amount:    number;
    pnl:       number;
    solUsed:   number;
    txSend:    string;
    txBurn:    string;
    timestamp: string;
  }>,
};

let cachedHolders: Holder[] = [];

export function updateHolders(holders: Holder[]): void {
  cachedHolders = holders;
}

// ─────────────────────────────────────────────────────────────
// ENDPOINTS
// ─────────────────────────────────────────────────────────────

// GET /api/stats
app.get("/api/stats", (_req, res) => {
  res.json({
    success: true,
    data: {
      totalCycles:      stats.totalCycles,
      totalDistributed: stats.totalDistributed.toFixed(2),
      totalBurned:      stats.totalBurned.toFixed(2),
      totalSolUsed:     stats.totalSolUsed.toFixed(6),
      lastRecipient:    stats.lastRecipient,
      uptime:           process.uptime(),
    },
  });
});

// GET /api/distributions  (latest 10, newest first)
app.get("/api/distributions", (_req, res) => {
  res.json({
    success: true,
    data: [...stats.recentDistributions].reverse().slice(0, 10),
  });
});

// GET /api/holders  (current cycle's eligible holders, sorted by PnL asc)
app.get("/api/holders", (_req, res) => {
  res.json({
    success: true,
    count: cachedHolders.length,
    data: cachedHolders.map(h => ({
      wallet:       h.wallet,
      balance:      h.balance,
      costBasis:    h.costBasis,
      currentValue: h.currentValue,
      pnl:          h.pnl,
      swapBought:   h.swapBought,
      retainedRatio: h.retainedRatio,
    })),
  });
});

// GET /health
app.get("/health", (_req, res) => {
  res.json({ status: "ok", uptime: process.uptime(), token: "$CRABSTAR" });
});

// ─────────────────────────────────────────────────────────────
// START
// ─────────────────────────────────────────────────────────────
export function startAPI(): void {
  app.listen(CONFIG.API_PORT, () => {
    log.ok(`🌐  API running on http://localhost:${CONFIG.API_PORT}`);
    log.info(`    /api/stats         — global stats`);
    log.info(`    /api/distributions — recent cycles`);
    log.info(`    /api/holders       — live holder list`);
    log.info(`    /health            — health check`);
  });
}
