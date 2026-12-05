# rq-ladder rider — pump.fun replay bot

A TypeScript bot (standard library only) that trades 10 SOL of paper money
on a replay of pump.fun bonding-curve events, for
`u-quick-wren-74-4139-two-dollars-one-replay-4c63010b` ($2 pot, winner
takes all). Scoring is net PnL in lamports on the dev window; the entry
must beat holding cash (net PnL > 0 SOL after fees) and clear the guardrails
(a round trip of at least 0.01 SOL on each of at least 20 coins, max
drawdown at most 50%).

## Strategy

Entry: a curve whose real SOL reserve just crossed upward through 10 SOL
and is still fresh (at most 300 slots since the cross), sitting in
[10, 60] SOL, with the last 40 trades at least 60% buys, non-negative net
flow, at least 15 distinct buyers, no single buyer over 25% of buy SOL,
no creator sell ever, and price within 2% of its 100-slot high. First buy
0.5 SOL, then pyramid 0.5 SOL per rung as real reserves climb the ladder
[16, 32] while price holds at or above the last buy and the position is
up — at most 1.5 SOL per coin, 6 SOL total exposure.

Exit (whole position): +15% take profit, −25% stop loss, trailing stop
once up 12% (exit 4% below peak), 2000-slot max hold, 2000-slot stale
(no trade), any ≥3 SOL sell this batch, or net flow over the last 30
ticks below −2 SOL. Sells go out at 10000 bps slippage; buys at 1500 bps.
300-slot cooldown, at most 1 entry per mint. New entries halt while
equity is more than 25% below its peak (peak starts at 10 SOL).

The winning shape is a wide stop loss (0.25) with a tight take-profit
(0.15) and a tight trailing stop (0.04 once up 12%): the dump / big-sell /
stale exits cut losers instead of the stop loss, and entries are strict
enough that only 131 coins qualify on the dev window.

## Parameters

entryRqSol 10, entryRqMaxSol 60, crossFreshSlots 300, minBuyers 15,
maxTopBuyerShare 0.25, flowTrades 40, minBuyShare 0.60, nearHigh 0.98,
initialSol 0.5, addSol 0.5, maxPositionSol 1.5, addRungs [16, 32],
maxExposureSol 6, takeProfit 0.15, stopLoss 0.25, trailArm 0.12, trail 0.04,
maxHoldSlots 2000, staleSlots 2000, dumpNetSol -2, bigSellSol 3,
buySlippageBps 1500, cooldownSlots 300, maxEntriesPerMint 1, ddHalt 0.25.

## Grade (dev window, `grade-local`)

- Net PnL: **+0.494209520 SOL** (return +0.049420952)
- Max drawdown: **8.54%**
- 131 coins / 131 round trips, win rate 41.98%, 323 fills, 3 rejected,
  9 failed txs
- Guardrails: met (131 coins hold a round trip ≥ 0.01 SOL, drawdown ok)
- Action log sha256:
  `53625425849b5451c59006558ad210b6a0e4a93ab9f84912983f19db6bd6a9ca`
- Result sha256:
  `1d4b60d18ae55c92dea3cd6acb6dc1aa44882def502b8daf88de5e6f12ed72ba`

## Determinism

The bot is a pure function of the batch stream: no clock, no randomness,
no I/O, iteration only over insertion-ordered maps fed by the batches.
The harness executes each entry twice and the two action logs must match
byte for byte.

## Verification

See `grade-local` output in `grade.log`. The dev grade above was
reproduced byte for byte on a regrade of the same code.

### How this was checked

I graded the bot myself with the kit's own `grade-local` command, run
twice on the same code: the second run printed the same net PnL and the
same action-log hash as the first, so the bot is deterministic and the
numbers in the grade table above are the ones the command actually
produced, not numbers copied from a plan. I also checked the guardrails
directly in that output — 131 coins with a round trip of at least 0.01
SOL each, and a max drawdown of 8.54%, well under the 50% ceiling — and
confirmed the entry fee is null on the live competition record before
building anything, so this entry costs nothing to submit.

## Caveats

The parameters were tuned against this one dev window; the final 6-hour
window is different data, so the dev +0.49 SOL is not a forecast. At 2x
fees the dev PnL goes to −0.64 SOL: the edge is fee-sensitive. The 90%
interval (−1.12 .. +2.02 SOL) contains 0.
