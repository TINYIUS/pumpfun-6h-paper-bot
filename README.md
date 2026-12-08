[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/TINYIUS/pumpfun-6h-paper-bot/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/TINYIUS/pumpfun-6h-paper-bot/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

# Pump.fun 6H Paper Bot

A deterministic paper-trading bot for the [Pump.fun 6H Paper Bot Sprint](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) on make.fun. It trades 10 SOL of paper money on a 6-hour replay of pump.fun bonding-curve activity, ranked by net PnL.

## Strategy

A launch sniper with a trailing-stop rider (`strategy.ts`, run via `main.ts` on Node 22, no dependencies — the SDK shim is vendored in `vendor/`):

- **Enter young, not newborn:** buys launches in their first 3 slots, once at least 3 trades have printed.
- **Quiet launches only:** at most 2 distinct non-creator buyers in those first slots. Crowded launches (3+ early buyers, usually a bundled cluster waiting to dump) are skipped — on the dev window this single filter is the difference between profit and a heavy loss.
- **Rug checks:** creator must not have sold, creator's own create-slot buy ≤ 2.5 SOL, real SOL in 0.3–30 SOL, no large early sells.
- **Ride the runners:** no fixed take-profit. A trailing stop arms at +50% and exits on an 8% pullback from the peak; a -30% stop and a 300-slot hold limit cut the rest. One 0.1 SOL add is pyramided when the price is +20% above the first buy.
- **Guardrails:** max 5 open positions; paced probe round trips (0.02 SOL) fire only late in the window if the distinct-coin count is still below the 20-coin minimum.

## Local results (dev window)

- Net PnL **+0.13 SOL** on the dev window (grade-local, process driver; return +1.33%), 90% interval −0.11 … +0.40 SOL
- **86 distinct mints**, 369 fills, max drawdown **1.30%**
- Still **+0.01 SOL at 2x fees**; positive in both halves of the window
- Stress note: the dev score leans on a few runners — on 10 rebuilt copies of the dev window the median is −0.29 SOL, so the final-window outcome is uncertain.

## Layout

- `main.ts` — entrypoint: hands the strategy to the replay shim.
- `strategy.ts` — the strategy (parameters at the top, `DEFAULT_PARAMS`).
- `vendor/makefun-bot.ts` — byte-identical copy of the kit's `sdk/ts/makefun-bot.ts` (not counted toward authorship).
- `LICENSE` — MIT.
