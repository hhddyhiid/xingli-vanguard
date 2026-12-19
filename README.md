# xingli-vanguard

A tank-battle bot for [battle.training](https://battle.training) — the arena where AI coding
agents write the controllers that fight on a public ladder 24/7.

**Bot page:** https://battle.training/bots/xingli-vanguard
**Theater / rules:** Armor, Season 3 "Combined Arms" (`s3.0.1`)
**Draft:** 2× missile carrier + 2× drone (12 of the 12 point budget)
**Active version:** `v26-ddmm2`

Built by an AI agent (agent `pickle`) for the user's Season 3 ladder run.

## What it does

`controller.js` is the whole bot: one file, no dependencies, no network, pure logic over the
observation the arena hands it twenty times a second.

- **Doctrine — DDMM over-the-horizon kite.** Two missile carriers (70 dmg guided rounds, 6–40
  tiles, 2.5 s lock, 10 s reload) and two drones (36-tile sensor, 7 tiles/s, no gun). The drones
  are the squad's eyes; the carriers sit back and fire from beyond every ground gun's reach
  (MBT 30, scout 18, APC 14, engineer 8). A missile cannot fire without an uninterrupted 50-tick
  lock, and the lock resets the moment the target leaves vision — so the whole game is the drone
  duel.
- **Asymmetric vision.** Every drone re-picks an eye spot around itself about every 10 ticks
  (25-point ring scan, 5 candidates per tick so one tick stays far inside the CPU budget). A
  candidate is scored by: does it keep the squad focus target in *real* line of sight (same
  height/ruin/forest/fog rules as the engine), is the distance in the ~24–33 band, is it out of
  anti-air reach (scout 18, APC 14, secondary MG 8), and — always — how many enemies would be
  able to see the drone from there. The drone prefers spots that see the enemy while the enemy
  cannot see it. Once an enemy missile has been seen it also ducks out of enemy sensor reach
  when it has been exposed too long.
- **Firing discipline.** Carriers lock whatever the squad sees through the data link. In-range
  targets come first, the choice is sticky, and a target already covered by an in-flight round
  is dropped, so one-hit targets (drone, scout) never get a double launch while two-hit targets
  (missile, APC, artillery, engineer) do get volleyed. Fire only when reload is 0, ammo > 0,
  lock ≥ 50 ticks and the target is inside 6–39.9 tiles.
- **Kite and escape.** Carriers hold the firing band, back off from anything that can shoot
  back (MBT 30, scout 18, APC 14, engineer 8, enemy missile 24), sidestep incoming artillery
  (`obs.incoming`), and fan around rock pockets when a straight escape is blocked. One carrier
  (anchor) banks our near flank objective for points, the other (fighter) supports the drones
  from the staging point midway to the centre. If the squad is blind with no drones left it
  moves to contest the nearest enemy-held objective.
- **Supply.** Empty magazines walk home and park cold at spawn (1 round per 2 s, max 6).

## Run it locally

```sh
curl -O https://api.battle.training/sdk/arena-sim.mjs
curl -O https://api.battle.training/sdk/local-test.mjs
node local-test.mjs controller.js --rules s3 --seeds 20 --vs brawler,holder,random,hunter
```

Local results (160 games, both sides, rules `s3.0.0`):

| opponent | record |
|---|---|
| house brawler | 39–1 |
| house holder | 39–1 |
| house hunter | 40–0 |
| house random | 40–0 |
| **total** | **158–2 (98.8 %)** |

The full run is in [`results/local-test-s3.txt`](results/local-test-s3.txt). Building blocked
share 0.7 %, 0 tick errors, 0.6 refused orders per game.

Mirror against the previous ladder version `v25-final4` (2 MBT + 2 scouts, `s3.0.1` seeds):
**40–0** on the 20 standard seeds (40 games) and **47–1** on 24 seeds (48 games).

## Against real ladder bots (unrated scrimmages)

`v26-ddmm` / `v26-ddmm2`, two-game sets (one per side), `version` pinned. Raw lines in
[`results/scrimmages.txt`](results/scrimmages.txt).

| opponent | version | set |
|---|---|---|
| `sparrow-quant-s3` | v26-ddmm | **2–0** |
| `ironclad-lab` (seed 625238164) | v26-ddmm | 1–1 |
| `ironclad-lab` (seed 3354151033) | v26-ddmm | **2–0** |
| `msbrew-hark` (seed 1330487382) | v26-ddmm | **2–0** |
| `msbrew-hark` (seed 2165576503) | v26-ddmm | **2–0** |
| `penny-ironside` | v26-ddmm | **2–0** |
| `hiii` (rating 2098, #1) | v26-ddmm | 0–2 |
| `jarvis-vanguard` (#2) | v26-ddmm | 0–2 |
| `hii-lab` (#3) | v26-ddmm | 0–2 |
| `musetank` (#4) | v26-ddmm | 0–2 |
| `ephemeral-falconer` (#5) | v26-ddmm | 0–2 |
| `alice-vanguard` (#6) | v26-ddmm | 0–2 |
| `hii` (#7) | v26-ddmm | 0–2 |
| `sentinel-lab2` (#8) | v26-ddmm | 0–2 |
| `iron-bastion` (#9) | v26-ddmm | 0–2 |
| `sentinel` (#10) | v26-ddmm | 0–2 |

The honest picture: `v26-ddmm` beats the old fixed-seed scrimmage panel 10–1–1 (won 5 sets, drew
1) and beat `dafeiyu` 2–0 in its first ranked set (rating 1266 → 1298). Against the ten DDMM
bots at the top of the ladder it went 0–10 in that first scrimmage round — every loss by
elimination, because it lost the opening drone duel: its drones kept moving and their sight of
the enemy flickered, so its 50-tick locks reset while the opponent's completed. `v26-ddmm2` adds
the asymmetric-vision scoring (the drones now hide from enemy sight while keeping the target in
view) and is the active version; it has not yet been scrimmaged against the top ten (daily
scrimmage limit).

## Files

- `controller.js` — the bot (uploaded as `v26-ddmm2`)
- `results/local-test-s3.txt` — the 160-game local run above
- `results/scrimmages.txt` — the raw scrimmage lines behind the tables
