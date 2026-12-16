# Task 17: City screen

## Goal

A live view of the night: a city skyline at night with one window per bug, which goes dark when the process is killed and lights up again on resume.

## Read first

`docs/SPEC.md` sections 10.2 and 10.3. The screen reads only `events.jsonl`; it must not import the driver or read the ledger. It can therefore be built from a recorded `events.jsonl` while a night runs, in parallel with tasks 12 to 16.

## Files

- `src/city/server.ts`: `pbm city [--night <id>] [--port 4321]`: a small `node:http` server (no framework) that serves one static page and a Server-Sent Events stream of new lines from `events.jsonl` (tail by polling the file size every 500 ms; handle truncated last lines). It also sends a `liveness` message every 5 s saying whether the pid of the latest event is alive.
- `src/city/state.ts`: a pure reducer `(CityState, PbmEvent) => CityState` implementing the colour, activity, blackout and relight rules of SPEC 10.3. This is where the tests go.
- `src/city/public/index.html`, `city.js`, `city.css`: buildings drawn with SVG or canvas, one lit window per bug in rank order, a status line (time, current bug and step, which agent is working, PRs opened), a blackout overlay, and a banner on relight with the gap and "finished work not repeated". Respect `prefers-reduced-motion`. No external network requests (fonts, scripts) so it works offline.

## Tests

- The reducer over a recorded night with a pause (`night.paused`, heartbeats with `waiting`, `night.unpaused`): the city shows "waiting", never a blackout.
- The reducer over a recorded night with a kill and resume: window colours after each event; blackout after 30 s without events (injected clock); relight on `night.resumed`.
- The tail reader: appended lines are emitted once, a partial last line is held until complete.
- Server: SSE endpoint sends existing events then new ones (start the server on port 0 in the test).

## Done when

`npm run check` passes, and running `pbm city` next to `scripts/pull-the-plug.sh` shows the windows go dark on the kill and relight on resume.
