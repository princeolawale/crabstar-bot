# CRABSTAR WILDE — Backend

## Mechanism
- Every 5 minutes the bot checks all $CRABSTAR holders
- Finds the wallet with the **biggest unrealized PnL loss**
- Claims creator fees from pump.fun
- Uses those SOL to **buyback $CRABSTAR on Jupiter**
- Splits the bought tokens **50/50**:
  - **50%** → airdropped to the top loser wallet
  - **50%** → SPL burned forever (reduces supply)

---

## Setup

### 1. Install dependencies
```bash
npm install
```

### 2. Configure environment
```bash
cp .env.example .env
# Edit .env with your values:
#   PRIVATE_KEY  — creator wallet private key (base58)
#   TOKEN_MINT   — $CRABSTAR mint address
#   RPC_URL      — Helius/QuickNode recommended
```

### 3. Build & run
```bash
npm run build
npm start
# or for development:
npm run dev
```

---

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/stats` | Global bot stats |
| GET | `/api/distributions` | Last 10 cycles |
| GET | `/api/holders` | Current holder list sorted by PnL |
| GET | `/health` | Health check |

---

## Frontend Connection

In `frontend/index.html`, update this line to your deployed backend URL:
```js
const API = 'http://localhost:3001';
// → change to e.g. 'https://your-backend.fly.dev'
```

---

## Deployment (example — Fly.io)
```bash
fly launch
fly secrets set PRIVATE_KEY=xxx TOKEN_MINT=xxx RPC_URL=xxx
fly deploy
```

## Notes
- The bot wallet must be the **token creator** wallet to claim pump.fun fees
- Recommended RPC: **Helius** (supports DAS `getTokenAccounts` for full holder list)
- Without Helius, falls back to `getTokenLargestAccounts` (top 20 only)
- Burn method `spl` is recommended — actually reduces total supply
