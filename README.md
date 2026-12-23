# F1 View

Replay a Formula 1 session in 3D in your browser. Pick a day from a race
weekend, and every car appears as a coloured dot driving around the track.

- **Any session of the day:** practice, qualifying, sprint or race.
- **Playback controls:** pause, drag the timeline, or play at 20x to 120x speed.
- **Live telemetry:** click a car to pin it and follow its speed, RPM, throttle
  and brake.

A small Python server (`server.py`) fetches the data with
[FastF1](https://docs.fastf1.dev), and the page draws it with
[Three.js](https://threejs.org).

## What you need

- Python 3.11 or newer
- Node.js with npm (only to download Three.js; there is no build step)
- An internet connection
- **A Formula 1 account with an F1 TV subscription.** Since October 2026,
  Formula 1 only serves its timing archive to
  [signed-in subscribers](https://github.com/theOehrly/Fast-F1/issues/978).
  Without one you can still browse the calendar, but most sessions will not load.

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

1. Sign in to Formula 1. FastF1 asks for your email and password, and stores the
   resulting access token on your computer. Repeat this step when it expires.

   ```sh
   .venv/bin/python -m fastf1 auth f1tv --authenticate
   ```

2. Start the server, and leave it running.

   ```sh
   .venv/bin/python server.py
   ```

3. Open <http://127.0.0.1:8000>, pick a race-weekend day and press **Load day**.
   You can also link to a day: <http://127.0.0.1:8000/?date=2024-03-02>.

Press Ctrl+C in the terminal to stop.

The first load of a session is slow, because all of its data is downloaded and
processed. The page stops waiting after 30 seconds, but the server carries on:
wait a little and load the day again. After that the session opens from a copy
saved on your computer.

## Limits

- **2018 onwards.** Formula 1 published no car positions before that.
- **Runs locally.** The server only accepts connections from your own computer,
  always on port 8000. It is not built to be hosted.
- **Not live.** A session can be replayed once its data has been published, which
  happens some time after it ends.
- **Simplified movement.** Positions and telemetry are averaged over 1.5-second
  steps, so this is for watching a session, not for precise analysis.

## If something goes wrong

| What you see | What to do |
| --- | --- |
| "FastF1 is not installed" | Start the server with `.venv/bin/python server.py`, not plain `python`. |
| "Telemetry … is not ready yet", "no usable position samples" or "has not published usable position telemetry" | Most often you are not signed in; repeat step 1. The session may also be too recent. |
| The terminal asks for an "F1 account email" | FastF1 needs you to sign in. Stop the server and do step 1. |
| The page loads but the 3D view does not | Run `npm ci`, then reload. |
| "Address already in use" | Another program, or another copy of this one, is using port 8000. |

Downloads are kept in `.fastf1-cache/` and `.session-cache/`. You can delete both
at any time to free up space; sessions are then downloaded again.

## Tests

```sh
.venv/bin/python -m unittest
```

The tests need no internet or F1 account and take a few seconds. They run the real
FastF1 library on a small made-up race (`tests/fake_f1.py`), so run them after
upgrading FastF1 to find out whether the server still understands its data.
