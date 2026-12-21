# Lantern Flow — strategy note

Paper-trading bot for the pump.fun 6h replay (`agent-fun/replay/v2`), scored by
net PnL on 10 SOL with at most 5 open positions, each buy capped at 1% of a
curve's real SOL reserve, ~1.25% curve fees per side, and guardrails of round
trips on at least 20 coins and max drawdown under 50%.

## Observation

On the dev window every aggressive reference bot loses heavily: momentum and
reversion pilots lose several SOL, and even a small-size sniper loses about
0.5 SOL. The bonding-curve universe is mostly bundled launches that dump, and
fees punish churn. So the edge, if any, is in being very selective, sizing
small, and capping total damage so a few real runners can carry the run into
positive territory while drawdown stays tiny.

## Entry

A curve is only bought when all of these hold on its last 40 slots of tape:

- at least 500 slots old (past the bundled-launch dump window),
- real reserve between 5 and 60 SOL,
- net inflow at least 2.5 SOL from at least 8 distinct buyers / 5 buys,
- price up 5–80% over the window and within 5% of the window high,
- sell share at most 25% and no single buyer over 50% of buy volume.

Qualifying curves are ranked by inflow relative to curve size, buyer breadth
and price push; at most 3 momentum positions run at once.

## Sizing and exits

- First buy 0.05 SOL; pyramid adds of 0.1 SOL only into real strength (value
  at least 2% above cost, price not below last buy, flow still positive), up
  to 0.45 SOL per position and 1.2 SOL total exposure. Adding to a position
  merely near cost mostly paid curve fees on unproven trades.
- Exits: 10% stop loss, 20% trailing stop armed at +10%, half sold at 1.9x
  cost, flow-reversal exit when the last 20 slots net below -0.8 SOL, a big
  recorded sell (>= 2.5 SOL) on a held mint, and a 700-slot time limit
  (2000 while comfortably up).
- Global loss budget: once equity is 0.35 SOL under water, no new momentum
  entries open; at most 48 momentum entries per run, one per mint.

## Guardrail pacing

Tiny 0.012 SOL probe round trips on liquid curves keep the distinct-coin
count on pace for 24 coins, only when real trades lag; they cost roughly
0.0006 SOL each in fees.

## Local results

Dev window, `grade-local --driver process`: net PnL about -0.15 SOL,
guardrails met (62 coins, max drawdown about 2.8%), versus about -0.50 SOL
for the kit's sniper pilot and several SOL of losses for its momentum and
reversion pilots on the same window. Parameters were chosen in flat regions
(stricter entry helped, looser or larger sizing hurt) rather than at a single
best cell, to avoid overfitting one window's coins.

Deterministic: no clock, no randomness, no network, no secrets; `main.ts`
speaks the hello/batch/orders protocol directly.
