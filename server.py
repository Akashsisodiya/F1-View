from __future__ import annotations

import json
import logging
import mimetypes
import os
import re
import sys
import threading
import time
from dataclasses import dataclass
from datetime import date, datetime, timezone
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parent
os.environ.setdefault("MPLCONFIGDIR", str(ROOT / ".matplotlib"))
os.environ.setdefault("XDG_CACHE_HOME", str(ROOT / ".cache"))

try:
    import fastf1
    import fastf1.plotting
    import pandas as pd
    import requests
except ModuleNotFoundError:
    fastf1 = None
    pd = None
    requests = None

FASTF1_CACHE_DIR = ROOT / ".fastf1-cache"
SESSION_CACHE_DIR = ROOT / ".session-cache"
PROCESSING_VERSION = 4
MAX_TRACK_POINTS = 900
POSITION_BUCKET_MS = 1500
ACTIVE_DISTANCE_THRESHOLD = 5.0

# FastF1 sets no network timeouts, so a stalled download would never fail. The read
# timeout is the longest silence allowed between bytes, not a limit on the whole download.
DOWNLOAD_TIMEOUT_SECONDS = (15, 30)
# How long one /api/session request waits before answering "still loading".
LOAD_POLL_SECONDS = 2.0
# How long a failure is kept for a client that has not collected it yet.
FAILED_LOAD_TTL_SECONDS = 30.0

SIGN_IN_MESSAGE = (
    "F1 returned no telemetry, and FastF1 is not signed in to an F1 account. Most seasons need an F1 TV "
    "subscription. Sign in with `.venv/bin/python -m fastf1 auth f1tv --authenticate`, then try again."
)

mimetypes.add_type("application/javascript", ".js")


@dataclass(frozen=True)
class SessionRef:
    year: int
    round_number: int
    event_name: str
    official_event_name: str
    location: str
    country: str
    session_name: str
    session_date: str
    telemetry_available: bool


def ensure_fastf1_cache() -> None:
    if not fastf1:
        return
    Path(os.environ["MPLCONFIGDIR"]).mkdir(exist_ok=True)
    Path(os.environ["XDG_CACHE_HOME"]).mkdir(exist_ok=True)
    FASTF1_CACHE_DIR.mkdir(exist_ok=True)
    SESSION_CACHE_DIR.mkdir(exist_ok=True)
    fastf1.Cache.enable_cache(str(FASTF1_CACHE_DIR))


def install_download_timeout() -> None:
    if not fastf1:
        return
    original_get = fastf1.Cache.requests_get

    def requests_get_with_timeout(url: Any, **kwargs: Any) -> Any:
        kwargs.setdefault("timeout", DOWNLOAD_TIMEOUT_SECONDS)
        return original_get(url, **kwargs)

    fastf1.Cache.requests_get = staticmethod(requests_get_with_timeout)


class DownloadError(RuntimeError):
    """The telemetry could not be downloaded, as opposed to not existing."""


class SignInRequiredError(RuntimeError):
    """FastF1 has no F1 account to download with, and got no telemetry without one."""


class SessionLoad:
    """One background load of a session, shared by every request that asks for it."""

    def __init__(self) -> None:
        self.started_at = time.monotonic()
        self.finished_at: float | None = None
        self.stage = "Starting"
        self.payload: dict[str, Any] | None = None
        self.error: Exception | None = None
        self.done = threading.Event()

    @property
    def elapsed_seconds(self) -> int:
        return int(time.monotonic() - self.started_at)

    @property
    def is_stale(self) -> bool:
        return self.finished_at is not None and time.monotonic() - self.finished_at > FAILED_LOAD_TTL_SECONDS


class LoadLogHandler(logging.Handler):
    """Follows FastF1's log for one load.

    FastF1 reports progress only through its log, and it logs download errors
    instead of raising them.
    """

    STAGE_PATTERN = re.compile(r"^(Fetching|Parsing|Processing) (.+?)\.\.\.$")
    STAGE_VERBS = {"Fetching": "Downloading", "Parsing": "Reading", "Processing": "Processing"}

    def __init__(self, load: SessionLoad) -> None:
        super().__init__(logging.DEBUG)
        self.load = load
        self.thread_id = threading.get_ident()
        self.last_exception: BaseException | None = None
        self.sign_in_failed = False

    def emit(self, record: logging.LogRecord) -> None:
        if record.thread != self.thread_id:
            return
        if record.exc_info:
            self.last_exception = record.exc_info[1]
        message = record.getMessage()
        if message.startswith("Failed to authenticate with Formula 1 account"):
            self.sign_in_failed = True
        match = self.STAGE_PATTERN.match(message)
        if match:
            self.load.stage = f"{self.STAGE_VERBS[match[1]]} {match[2]}"


session_loads: dict[tuple[int, int, str], SessionLoad] = {}
session_loads_lock = threading.Lock()


def run_session_load(key: tuple[int, int, str], load: SessionLoad) -> None:
    try:
        load.payload = build_session_payload(*key, load=load)
    except Exception as exc:
        load.error = exc
    finally:
        load.finished_at = time.monotonic()
        # A finished session is served from the disk cache from now on. A failure stays
        # until a client has collected it.
        if load.payload is not None:
            with session_loads_lock:
                session_loads.pop(key, None)
        load.done.set()


def get_or_start_session_load(key: tuple[int, int, str]) -> SessionLoad:
    with session_loads_lock:
        load = session_loads.get(key)
        if load is None or load.is_stale:
            load = SessionLoad()
            session_loads[key] = load
            threading.Thread(target=run_session_load, args=(key, load), daemon=True).start()
        return load


def discard_session_load(key: tuple[int, int, str], load: SessionLoad) -> None:
    with session_loads_lock:
        if session_loads.get(key) is load:
            del session_loads[key]


def parse_iso_day(raw_value: str | None) -> date:
    if not raw_value:
        raise ValueError("Missing required query parameter: date")
    return date.fromisoformat(raw_value)


def serialize_datetime(value: Any) -> str | None:
    if value is None:
        return None
    if pd is not None and pd.isna(value):
        return None
    if hasattr(value, "to_pydatetime"):
        value = value.to_pydatetime()
    if isinstance(value, datetime):
        return value.isoformat()
    return str(value)


def serialize_utc_datetime(value: Any) -> str | None:
    """Serialize a UTC datetime, adding the offset FastF1 leaves off so browsers don't read it as local time."""
    serialized = serialize_datetime(value)
    if serialized is None:
        return None
    parsed = datetime.fromisoformat(serialized)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.isoformat()


def session_cache_path(year: int, round_number: int, session_name: str) -> Path:
    safe_name = "".join(ch.lower() if ch.isalnum() else "-" for ch in session_name).strip("-")
    return SESSION_CACHE_DIR / f"{year}-{round_number:02d}-{safe_name}.json"


def load_processed_session(year: int, round_number: int, session_name: str) -> dict[str, Any] | None:
    cache_path = session_cache_path(year, round_number, session_name)
    if not cache_path.exists():
        return None

    try:
        payload = json.loads(cache_path.read_text())
    except json.JSONDecodeError:
        return None

    if payload.get("processingVersion") != PROCESSING_VERSION:
        return None
    # Sessions cached before the UTC offset was included still hold a bare timestamp.
    payload["sessionDate"] = serialize_utc_datetime(payload.get("sessionDate"))
    return payload


def save_processed_session(year: int, round_number: int, session_name: str, payload: dict[str, Any]) -> None:
    SESSION_CACHE_DIR.mkdir(exist_ok=True)
    cache_path = session_cache_path(year, round_number, session_name)
    cache_path.write_text(json.dumps(payload, separators=(",", ":")))


def iter_sessions_for_day(query_day: date) -> list[SessionRef]:
    if not fastf1 or pd is None:
        raise RuntimeError("FastF1 is not installed")

    ensure_fastf1_cache()
    schedule = fastf1.get_event_schedule(query_day.year, include_testing=False)
    sessions: list[SessionRef] = []

    for _, event in schedule.iterrows():
        telemetry_available = bool(event.get("F1ApiSupport", False)) and query_day.year >= 2018
        round_number = int(event["RoundNumber"])
        event_name = str(event["EventName"])
        official_event_name = str(event.get("OfficialEventName") or event_name)
        location = str(event.get("Location") or "")
        country = str(event.get("Country") or "")

        for session_index in range(1, 6):
            session_name = event.get(f"Session{session_index}")
            session_date = event.get(f"Session{session_index}Date")

            if not session_name or pd.isna(session_date):
                continue

            session_day = pd.Timestamp(session_date).date()
            if session_day != query_day:
                continue

            sessions.append(
                SessionRef(
                    year=query_day.year,
                    round_number=round_number,
                    event_name=event_name,
                    official_event_name=official_event_name,
                    location=location,
                    country=country,
                    session_name=str(session_name),
                    session_date=serialize_datetime(session_date) or query_day.isoformat(),
                    telemetry_available=telemetry_available,
                )
            )

    sessions.sort(key=lambda item: item.session_date)
    return sessions


def find_nearby_sessions(query_day: date) -> list[dict[str, Any]]:
    if not fastf1 or pd is None:
        return []

    ensure_fastf1_cache()
    schedule = fastf1.get_event_schedule(query_day.year, include_testing=False)
    candidates: list[tuple[int, date, dict[str, Any]]] = []

    for _, event in schedule.iterrows():
        for session_index in range(1, 6):
            session_name = event.get(f"Session{session_index}")
            session_date = event.get(f"Session{session_index}Date")
            if not session_name or pd.isna(session_date):
                continue

            day_value = pd.Timestamp(session_date).date()
            delta = abs((day_value - query_day).days)
            if delta == 0 or delta > 14:
                continue

            candidates.append(
                (
                    delta,
                    day_value,
                    {
                        "date": day_value.isoformat(),
                        "eventName": str(event["EventName"]),
                        "sessionName": str(session_name),
                    },
                )
            )

    candidates.sort(key=lambda item: (item[0], item[1]))
    nearby: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for _, _, payload in candidates:
        key = (payload["date"], payload["sessionName"])
        if key in seen:
            continue
        nearby.append(payload)
        seen.add(key)
        if len(nearby) == 4:
            break
    return nearby


def iter_recent_sessions(query_day: date, limit: int = 16, years_back: int = 2) -> list[SessionRef]:
    if not fastf1 or pd is None:
        raise RuntimeError("FastF1 is not installed")

    ensure_fastf1_cache()
    collected: list[tuple[Any, SessionRef]] = []
    earliest_year = max(2018, query_day.year - years_back)

    for year in range(query_day.year, earliest_year - 1, -1):
        schedule = fastf1.get_event_schedule(year, include_testing=False)

        for _, event in schedule.iterrows():
            telemetry_available = bool(event.get("F1ApiSupport", False)) and year >= 2018
            round_number = int(event["RoundNumber"])
            event_name = str(event["EventName"])
            official_event_name = str(event.get("OfficialEventName") or event_name)
            location = str(event.get("Location") or "")
            country = str(event.get("Country") or "")

            for session_index in range(1, 6):
                session_name = event.get(f"Session{session_index}")
                session_date = event.get(f"Session{session_index}Date")

                if not session_name or pd.isna(session_date):
                    continue

                timestamp = pd.Timestamp(session_date)
                if timestamp.date() > query_day:
                    continue

                collected.append(
                    (
                        timestamp.tz_convert("UTC") if timestamp.tzinfo else timestamp.tz_localize("UTC"),
                        SessionRef(
                            year=year,
                            round_number=round_number,
                            event_name=event_name,
                            official_event_name=official_event_name,
                            location=location,
                            country=country,
                            session_name=str(session_name),
                            session_date=serialize_datetime(timestamp) or query_day.isoformat(),
                            telemetry_available=telemetry_available,
                        ),
                    )
                )

    collected.sort(key=lambda item: item[0], reverse=True)
    return [session for _, session in collected[:limit]]


def pick_track_reference(session: Any) -> list[list[float]]:
    if pd is None:
        return []

    try:
        fastest_lap = session.laps.pick_fastest()
    except Exception:
        fastest_lap = None

    position_frame = None

    if fastest_lap is not None:
        try:
            position_frame = fastest_lap.get_pos_data()
        except Exception:
            position_frame = None

    if position_frame is None or position_frame.empty:
        for driver_number in session.drivers:
            candidate = session.pos_data.get(driver_number)
            if candidate is not None and not candidate.empty:
                position_frame = candidate
                break

    if position_frame is None or position_frame.empty:
        return []

    track = (
        position_frame.loc[:, ["X", "Y", "Z"]]
        .dropna()
        .astype(float)
    )

    if track.empty:
        return []

    if len(track) > MAX_TRACK_POINTS:
        step = max(1, len(track) // MAX_TRACK_POINTS)
        track = track.iloc[::step]

    return [
        [round(row.X / 10.0, 3), round(row.Y / 10.0, 3), round(row.Z / 10.0, 3)]
        for row in track.itertuples()
    ]


def color_for_driver(driver_result: Any, session: Any) -> str:
    abbreviation = str(driver_result.get("Abbreviation") or driver_result.get("BroadcastName") or "")
    if not abbreviation:
        return "#e7edf8"

    try:
        return fastf1.plotting.get_driver_color(abbreviation, session, colormap="official")
    except Exception:
        return "#e7edf8"


def build_driver_positions(position_frame: Any) -> list[list[float | int]]:
    frame = (
        position_frame.loc[:, ["SessionTime", "X", "Y", "Z", "Status"]]
        .dropna(subset=["SessionTime", "X", "Y", "Z"])
        .copy()
    )

    if frame.empty:
        return []

    frame["bucket"] = (
        (frame["SessionTime"].dt.total_seconds() * 1000).round().astype("int64") // POSITION_BUCKET_MS
    ) * POSITION_BUCKET_MS
    frame["onTrack"] = (frame["Status"] == "OnTrack").astype("int64")

    aggregated = (
        frame.groupby("bucket", sort=True, as_index=False)
        .agg({"X": "mean", "Y": "mean", "Z": "mean", "onTrack": "max"})
    )

    delta_x_prev = aggregated["X"].diff()
    delta_y_prev = aggregated["Y"].diff()
    delta_z_prev = aggregated["Z"].diff()
    delta_x_next = aggregated["X"].diff(-1)
    delta_y_next = aggregated["Y"].diff(-1)
    delta_z_next = aggregated["Z"].diff(-1)

    movement_prev = (delta_x_prev.pow(2) + delta_y_prev.pow(2) + delta_z_prev.pow(2)).pow(0.5)
    movement_next = (delta_x_next.pow(2) + delta_y_next.pow(2) + delta_z_next.pow(2)).pow(0.5)
    aggregated["active"] = (
        (aggregated["onTrack"] == 1)
        & (pd.concat([movement_prev.abs(), movement_next.abs()], axis=1).max(axis=1).fillna(0) >= ACTIVE_DISTANCE_THRESHOLD)
    ).astype("int64")

    return [
        [
            round(float(row.bucket) / 1000.0, 3),
            round(float(row.X) / 10.0, 3),
            round(float(row.Y) / 10.0, 3),
            round(float(row.Z) / 10.0, 3),
            int(row.onTrack),
            int(row.active),
        ]
        for row in aggregated.itertuples()
    ]


def build_driver_telemetry(car_frame: Any) -> list[list[float | int]]:
    available_columns = [
        column
        for column in ["SessionTime", "Speed", "RPM", "Throttle", "Brake"]
        if column in car_frame.columns
    ]
    if "SessionTime" not in available_columns:
        return []

    frame = car_frame.loc[:, available_columns].dropna(subset=["SessionTime"]).copy()

    if frame.empty:
        return []

    frame["bucket"] = (
        (frame["SessionTime"].dt.total_seconds() * 1000).round().astype("int64") // POSITION_BUCKET_MS
    ) * POSITION_BUCKET_MS

    for column in ["Speed", "RPM", "Throttle"]:
        if column not in frame.columns:
            frame[column] = 0

    if "Brake" in frame.columns:
        frame["Brake"] = frame["Brake"].fillna(False).astype("int64") * 100
    else:
        frame["Brake"] = 0

    aggregated = (
        frame.groupby("bucket", sort=True, as_index=False)
        .agg(
            {
                "Speed": "mean",
                "RPM": "mean",
                "Throttle": "mean",
                "Brake": "max",
            }
        )
    )

    return [
        [
            round(float(row.bucket) / 1000.0, 3),
            int(round(float(row.Speed))),
            int(round(float(row.RPM))),
            int(round(float(row.Throttle))),
            int(round(float(row.Brake))),
        ]
        for row in aggregated.itertuples()
    ]


def session_start_seconds(session: Any, duration: float) -> float:
    """Return when the session went live, in seconds from the start of the data feed.

    The feed begins well before the session does. Falls back to 0 (the start of the feed)
    when the session status data is missing.
    """
    try:
        start_time = session.session_start_time
    except Exception:
        return 0.0

    if start_time is None or pd.isna(start_time):
        return 0.0

    start_seconds = pd.Timedelta(start_time).total_seconds()
    if not 0 <= start_seconds < duration:
        return 0.0
    return round(start_seconds, 3)


def build_session_payload(
    year: int, round_number: int, session_name: str, load: SessionLoad
) -> dict[str, Any]:
    if not fastf1 or pd is None:
        raise RuntimeError("FastF1 is not installed. Install requirements first.")
    if year < 2018:
        raise ValueError("Position telemetry is only available for sessions from 2018 onwards.")

    cached = load_processed_session(year, round_number, session_name)
    if cached is not None:
        return cached

    ensure_fastf1_cache()
    session = fastf1.get_session(year, round_number, session_name)

    log_handler = LoadLogHandler(load)
    fastf1_logger = logging.getLogger("fastf1")
    fastf1_logger.addHandler(log_handler)
    try:
        session.load(laps=True, telemetry=True, weather=False, messages=False)
    finally:
        fastf1_logger.removeHandler(log_handler)
    load.stage = "Building the replay"

    if not session.f1_api_support:
        raise ValueError("FastF1 does not provide position telemetry for this session.")

    try:
        driver_numbers = list(session.drivers)
        position_data = session.pos_data
        car_data = session.car_data
    except Exception as exc:
        # Telemetry is the last thing FastF1 loads, so the last logged error is the reason.
        reason = log_handler.last_exception
        if isinstance(reason, requests.RequestException):
            # requests reports a timeout in the middle of a download as a ConnectionError.
            if isinstance(reason, requests.Timeout) or "timed out" in str(reason):
                raise DownloadError("The F1 telemetry service stopped responding during the download.") from exc
            raise DownloadError("Could not connect to the F1 telemetry service to download this session.") from exc
        if log_handler.sign_in_failed:
            raise SignInRequiredError(SIGN_IN_MESSAGE) from exc
        raise ValueError("FastF1 has not published usable position telemetry for this session yet.") from exc

    drivers_payload: list[dict[str, Any]] = []
    max_time = 0.0

    for driver_number in driver_numbers:
        position_frame = position_data.get(driver_number)
        if position_frame is None or position_frame.empty:
            continue

        samples = build_driver_positions(position_frame)
        if not samples:
            continue
        if not any(sample[5] == 1 for sample in samples):
            continue

        telemetry_frame = car_data.get(driver_number)
        telemetry = build_driver_telemetry(telemetry_frame) if telemetry_frame is not None and not telemetry_frame.empty else []

        driver_result = session.get_driver(driver_number)
        color = color_for_driver(driver_result, session)
        full_name = str(driver_result.get("FullName") or driver_result.get("BroadcastName") or driver_result.get("Abbreviation") or driver_number)

        drivers_payload.append(
            {
                "number": str(driver_number),
                "abbreviation": str(driver_result.get("Abbreviation") or driver_number),
                "name": full_name,
                "broadcastName": str(driver_result.get("BroadcastName") or full_name),
                "team": str(driver_result.get("TeamName") or "Unknown"),
                "color": color,
                "positions": samples,
                "telemetry": telemetry,
            }
        )

        max_time = max(max_time, samples[-1][0])

    if not drivers_payload and log_handler.sign_in_failed:
        raise SignInRequiredError(SIGN_IN_MESSAGE)
    if not drivers_payload:
        raise ValueError("No position samples were returned for this session.")

    try:
        fastest_lap = session.laps.pick_fastest()
    except Exception:
        fastest_lap = None

    fastest_driver = None
    fastest_seconds = None
    if fastest_lap is not None:
        fastest_driver = str(fastest_lap.get("Driver") or "")
        lap_time = fastest_lap.get("LapTime")
        if lap_time is not None and not pd.isna(lap_time):
            fastest_seconds = round(float(lap_time.total_seconds()), 3)

    payload = {
        "processingVersion": PROCESSING_VERSION,
        "year": year,
        "roundNumber": round_number,
        "eventName": str(session.event["EventName"]),
        "officialEventName": str(session.event.get("OfficialEventName") or session.event["EventName"]),
        "location": str(session.event.get("Location") or ""),
        "country": str(session.event.get("Country") or ""),
        "sessionName": session.name,
        "sessionDate": serialize_utc_datetime(session.date),
        "durationSeconds": round(max_time, 3),
        "sessionStartSeconds": session_start_seconds(session, max_time),
        "track": pick_track_reference(session),
        "drivers": drivers_payload,
        "summary": {
            "driverCount": len(drivers_payload),
            "lapCount": int(len(session.laps)) if session.laps is not None else 0,
            "fastestLapDriver": fastest_driver,
            "fastestLapSeconds": fastest_seconds,
        },
    }

    save_processed_session(year, round_number, session_name, payload)
    return payload


class AppHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def do_GET(self) -> None:
        parsed = urlparse(self.path)

        if parsed.path == "/api/day":
            self.handle_day_request(parsed.query)
            return

        if parsed.path == "/api/session":
            self.handle_session_request(parsed.query)
            return

        if parsed.path == "/api/recent":
            self.handle_recent_request(parsed.query)
            return

        super().do_GET()

    def log_message(self, format: str, *args: Any) -> None:
        print(f"{self.log_date_time_string()} {format % args}")

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def send_json(self, payload: dict[str, Any], status: HTTPStatus = HTTPStatus.OK) -> None:
        encoded = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def handle_day_request(self, query: str) -> None:
        params = parse_qs(query)

        try:
            query_day = parse_iso_day(params.get("date", [None])[0])
        except ValueError as exc:
            self.send_json({"error": str(exc)}, status=HTTPStatus.BAD_REQUEST)
            return

        try:
            sessions = iter_sessions_for_day(query_day)
        except Exception as exc:
            self.send_json(
                {
                    "error": str(exc),
                    "hint": "Install FastF1 and start this app with `.venv/bin/python server.py`.",
                },
                status=HTTPStatus.SERVICE_UNAVAILABLE,
            )
            return

        self.send_json(
            {
                "date": query_day.isoformat(),
                "sessions": [session.__dict__ for session in sessions],
                "nearby": [] if sessions else find_nearby_sessions(query_day),
            }
        )

    def handle_session_request(self, query: str) -> None:
        params = parse_qs(query)

        try:
            year = int(params.get("year", [""])[0])
            round_number = int(params.get("round", [""])[0])
            session_name = params.get("session", [""])[0]
            if not session_name:
                raise ValueError("Missing required query parameter: session")
        except ValueError as exc:
            self.send_json({"error": str(exc)}, status=HTTPStatus.BAD_REQUEST)
            return

        key = (year, round_number, session_name)
        load = get_or_start_session_load(key)
        if not load.done.wait(LOAD_POLL_SECONDS):
            self.send_json(
                {"status": "loading", "stage": load.stage, "elapsedSeconds": load.elapsed_seconds},
                status=HTTPStatus.ACCEPTED,
            )
            return

        if load.payload is not None:
            self.send_json(load.payload)
            return

        discard_session_load(key, load)
        if isinstance(load.error, ValueError):
            status = HTTPStatus.UNPROCESSABLE_ENTITY
        elif isinstance(load.error, SignInRequiredError):
            status = HTTPStatus.UNAUTHORIZED
        elif isinstance(load.error, DownloadError):
            status = HTTPStatus.BAD_GATEWAY
        else:
            status = HTTPStatus.INTERNAL_SERVER_ERROR
        self.send_json({"error": str(load.error) or type(load.error).__name__}, status=status)

    def handle_recent_request(self, query: str) -> None:
        params = parse_qs(query)

        try:
            query_day = parse_iso_day(params.get("date", [None])[0])
            limit = int(params.get("limit", ["16"])[0])
        except ValueError as exc:
            self.send_json({"error": str(exc)}, status=HTTPStatus.BAD_REQUEST)
            return

        try:
            sessions = iter_recent_sessions(query_day, limit=max(1, min(limit, 40)))
        except Exception as exc:
            self.send_json(
                {
                    "error": str(exc),
                    "hint": "Install FastF1 and start this app with `.venv/bin/python server.py`.",
                },
                status=HTTPStatus.SERVICE_UNAVAILABLE,
            )
            return

        self.send_json(
            {
                "date": query_day.isoformat(),
                "sessions": [session.__dict__ for session in sessions],
            }
        )


def main() -> None:
    ensure_fastf1_cache()
    install_download_timeout()
    # In a terminal, FastF1 would stop a download to ask for an F1 login, where nobody
    # looking at the page would see it. Without a terminal it carries on signed out.
    sys.stdin = open(os.devnull)
    port = 8000
    server = ThreadingHTTPServer(("127.0.0.1", port), AppHandler)
    print(f"Serving FastF1 track viewer at http://127.0.0.1:{port}")
    server.serve_forever()


if __name__ == "__main__":
    main()
