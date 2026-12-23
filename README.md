# F1 View

Replay a Formula 1 race in 3D in your browser. Pick a race, and every car appears
as a coloured dot driving around the track.

- **Races only:** every Grand Prix of 2021 and 2022, the seasons that load without an
  F1 TV sign-in.
- **Playback controls:** pause, drag the timeline, or play at 1x to 120x speed. A race
  opens at its start; drag the timeline back for earlier footage.
- **Live telemetry:** click a car to follow its speed, RPM, throttle and brake.

A small Python server (`server.py`) fetches the data with
[FastF1](https://docs.fastf1.dev), and the page draws it with
[Three.js](https://threejs.org).

## What you need

- Python 3.11 or newer
- Node.js with npm (only to download Three.js; there is no build step)
- An internet connection

### Other seasons

Since October 2026, Formula 1 only serves its timing archive to signed-in F1 TV
subscribers. Without a sign-in, FastF1 falls back to its own public copy, which holds
only 2021 and 2022, so those are the seasons in the list. To add others (2018 onwards):

1. Sign in. FastF1 asks for your email and password, and stores the resulting access
   token on your computer. Repeat this step when it expires.

   ```sh
   .venv/bin/python -m fastf1 auth f1tv --authenticate
   ```

2. Add the years to `RACE_SEASONS` in `server.py`, and restart the server.

## Install

```sh
git clone https://github.com/Akashsisodiya/F1-View.git
cd F1-View
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
npm ci
```

On Windows, use `py -m venv .venv` to create the environment, and
`.venv\Scripts\python` wherever these steps say `.venv/bin/python`.

## Run

1. Start the server, and leave it running.

   ```sh
   .venv/bin/python server.py
   ```

2. Open <http://127.0.0.1:8000> and pick a race. You can also link to one:
   <http://127.0.0.1:8000/?race=2021-22> is round 22 of 2021.

Press Ctrl+C in the terminal to stop. To use another port, set `PORT`, for example
`PORT=8001 .venv/bin/python server.py`.

The first load of a race is slow (about 25 seconds in testing), because all of its data
is downloaded and processed. After that it opens from a copy saved on your computer.

## Limits

- **2018 onwards.** Formula 1 published no car positions before that.
- **Runs locally.** The server only accepts connections from your own computer.
  It is not built to be hosted.
- **Not live.** A race can be replayed once its data has been published, which
  happens some time after it ends.
- **Simplified movement.** Positions and telemetry are averaged over 1.5-second
  steps, so this is for watching a race, not for precise analysis.

## If something goes wrong

| What you see | What to do |
| --- | --- |
| "FastF1 is not installed" | Start the server with `.venv/bin/python server.py`, not plain `python`. |
| "FastF1 is not signed in to an F1 account" | That season needs a sign-in; see [Other seasons](#other-seasons). |
| "Could not connect to the F1 telemetry service" | Check your internet connection, then press **Try again**. |
| The page loads but the 3D view does not | Run `npm ci`, then reload. |
| "Address already in use" | Another program, or another copy of this one, is using port 8000. Set another `PORT`. |

Downloads are kept in `.fastf1-cache/` and `.session-cache/`. You can delete both
at any time to free up space; races are then downloaded again.

## Tests

```sh
.venv/bin/python -m unittest
```

The tests need no internet or F1 account and take a few seconds. They run the real
FastF1 library on a small made-up race (`tests/fake_f1.py`), so run them after
upgrading FastF1 to find out whether the server still understands its data.
