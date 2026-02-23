import dotenv from "dotenv";
dotenv.config();

export const CONFIG = {
  // Solana RPC
  RPC_URL: process.env.RPC_URL || "https://api.mainnet-beta.solana.com",

  // Bot wallet private key (base58) — must be the token creator wallet
  PRIVATE_KEY: process.env.PRIVATE_KEY || "",

  // $CRABSTAR token mint address
  TOKEN_MINT: process.env.TOKEN_MINT || "",

  // Platform
  PLATFORM: "pumpfun" as const,

  // Timing
  INTERVAL_SEC: parseInt(process.env.INTERVAL_SEC || "300", 10),
  JITTER_SEC:   parseInt(process.env.JITTER_SEC   || "2",   10),

  // Jupiter V6

  // Min SOL from fees to trigger a cycle
  MIN_FEE_SOL: parseFloat(process.env.MIN_FEE_SOL || "0.005"),

  // Burn method
  BURN_METHOD: (process.env.BURN_METHOD || "spl") as "spl" | "dead_wallet",
  DEAD_WALLET: process.env.DEAD_WALLET || "1nc1nerator11111111111111111111111111111111",

  // Log level
  LOG_LEVEL: process.env.LOG_LEVEL || "info",

  // API server port
  API_PORT: parseInt(process.env.API_PORT || "3001", 10),
};

export function validate(): void {
  if (!CONFIG.PRIVATE_KEY)
    throw new Error("❌  PRIVATE_KEY is required in .env");
  if (!CONFIG.TOKEN_MINT)
    throw new Error("❌  TOKEN_MINT is required in .env");
  if (CONFIG.PRIVATE_KEY.length < 32)
    throw new Error("❌  PRIVATE_KEY looks invalid (too short)");
  if (CONFIG.TOKEN_MINT.length < 32)
    throw new Error("❌  TOKEN_MINT looks invalid (too short)");
}
