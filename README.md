# Sealord — Open World Sailing

An open-world sailing game for the browser: one ship, thirteen ports and a
whole ocean under fog. Take cargo quests from port to port, follow the dashed
route line to the target landmark, steer by compass and wind, and chart the
sea — explored water stays clear forever, on the chart, the expanded map and
the planet view alike.

## Play

Serve `game/` with any static HTTP server and open `game/index.html` in a
desktop browser. No network requests, no build step.

- Click **航行 (Sail)** to take the helm
- Drag the compass (or click the sea) to steer; space pauses
- **地图 / 实景** switches between chart and real view while sailing
- Scroll to zoom; coordinates and the ship's log can set a course
- Quest panel (top) shows cargo, destination, distance, bearing and reward;
  arrive within reach of the port to collect gold and take the next leg

## Layout

- `main.ts` — hand-in program: copies `game/` and `screenshots/` to
  `/output` (or `$MAKEFUN_OUTPUT_DIR`) and writes `dossier.json`
- `vendor/makefun-game.ts` — make.fun kit library, unchanged
- `game/` — the game: `index.html`, `game.js` (world simulation),
  `quest.js` / `quest.css` (quest layer), `assets/` (chart art, ship art,
  three looping sailing ambience tracks cross-faded by ship speed)
- `screenshots/` — four real renders of the game

## Notes

Contest cut prepared 2026-12-26 from the Sealord trial build 1E.35
(single-file HTML). Changes for the entry: embedded art/audio split into
`game/assets/` so `index.html` fits the size cap, plus the quest layer
(task, route line, target ring, gold) and an intro banner. World size,
ship speeds, fog rules and the save format are unchanged.
