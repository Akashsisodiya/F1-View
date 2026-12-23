"""A made-up race weekend, served to FastF1 in place of the internet.

FastF1 itself is not mocked. Only the HTTP layer below it is replaced, so the
real library downloads, parses and shapes this data exactly as it would a real
session. If a FastF1 upgrade changes what server.py receives, the tests notice.

The race: two cars drive two laps each, a third never leaves the garage.
Height (Z) equals the session time, so a sample's origin is easy to recognise.
"""

from __future__ import annotations

import base64
import io
import json
import math
import zlib
from datetime import datetime, timedelta
from unittest import mock

import requests
from urllib3 import HTTPResponse

YEAR = 2024
RACE_DAY = "2024-03-03"
START_UTC = datetime(2024, 3, 3, 12, 0, 0)
RACE_START = 5
RACE_END = 130

# number: (abbreviation, first name, last name, team, colour, lap end times)
DRIVERS = {
    "1": ("AAA", "Ada", "Alpha", "Red Bull Racing", "112233", (65.0, 125.0)),
    "44": ("BBB", "Ben", "Bravo", "Ferrari", "445566", (67.0, 124.0)),
    "99": ("CCC", "Cam", "Charlie", "Mercedes", "778899", ()),
}
# Car 44 sets the fastest lap: its second, from 67 s to 124 s.
FASTEST_LAP_START, FASTEST_LAP_END = DRIVERS["44"][5]


def _schedule() -> dict:
    """Two race weekends and a test, in the format of FastF1's schedule files."""
    events = [
        {
            "round_number": 0,
            "event_name": "Pre-Season Testing",
            "event_format": "testing",
            "event_date": "2024-02-23",
            "sessions": [("Practice 1", "2024-02-21T10:00:00")],
        },
        {
            "round_number": 1,
            "event_name": "Example Grand Prix",
            "event_format": "conventional",
            "event_date": "2024-03-03",
            "sessions": [
                ("Practice 1", "2024-03-01T14:30:00"),
                ("Practice 2", "2024-03-01T18:00:00"),
                ("Practice 3", "2024-03-02T15:30:00"),
                ("Qualifying", "2024-03-02T19:00:00"),
                ("Race", "2024-03-03T15:00:00"),
            ],
        },
        {
            "round_number": 2,
            "event_name": "Sample Grand Prix",
            "event_format": "conventional",
            "event_date": "2024-03-10",
            "f1_api_support": False,
            "sessions": [("Qualifying", "2024-03-09T20:00:00"), ("Race", "2024-03-10T20:00:00")],
        },
    ]

    rows = []
    for event in events:
        row = {
            "round_number": event["round_number"],
            "country": "Exampleland",
            "location": "Testville",
            "official_event_name": f"FORMULA 1 {event['event_name'].upper()} {YEAR}",
            "event_date": f"{event['event_date']}T00:00:00",
            "event_name": event["event_name"],
            "event_format": event["event_format"],
            "gmt_offset": "03:00",
            "f1_api_support": event.get("f1_api_support", True),
        }
        for index in range(5):
            name, start = event["sessions"][index] if index < len(event["sessions"]) else ("", None)
            row[f"session{index + 1}"] = name
            row[f"session{index + 1}_date"] = start
        rows.append(row)

    return {key: {str(i): row[key] for i, row in enumerate(rows)} for key in rows[0]}


def _clock(seconds: float) -> str:
    return "0" + str(timedelta(seconds=seconds) + timedelta(microseconds=1))[:11]


def _utc(seconds: float) -> str:
    return (START_UTC + timedelta(seconds=seconds)).strftime("%Y-%m-%dT%H:%M:%S.%f") + "Z"


def _stream(records: list[tuple[float, dict]], zipped: bool = False) -> str:
    lines = []
    for seconds, record in records:
        body = json.dumps(record)
        if zipped:
            deflate = zlib.compressobj(wbits=-zlib.MAX_WBITS)
            packed = deflate.compress(body.encode()) + deflate.flush()
            body = f'"{base64.b64encode(packed).decode()}"'
        lines.append(f"{_clock(seconds)}{body}\r\n")
    return "".join(lines)


def _driver_list() -> str:
    entries = {
        number: {
            "RacingNumber": number,
            "BroadcastName": f"{first[0]} {last.upper()}",
            "FullName": f"{first} {last.upper()}",
            "Tla": abbreviation,
            "Line": line,
            "TeamName": team,
            "TeamColour": colour,
            "FirstName": first,
            "LastName": last,
        }
        for line, (number, (abbreviation, first, last, team, colour, _)) in enumerate(DRIVERS.items(), 1)
    }
    return _stream([(0, entries)])


def _timing_data() -> str:
    records: list[tuple[float, dict]] = []
    for number, (*_, lap_ends) in DRIVERS.items():
        if not lap_ends:
            continue
        records.append((1, {"Lines": {number: {"InPit": False}}}))
        if number == "1":  # one pit stop, at the end of the first lap
            records.append((lap_ends[0] - 2, {"Lines": {number: {"InPit": True}}}))
            records.append((lap_ends[0] + 6, {"Lines": {number: {"InPit": False}}}))
        lap_start, best = RACE_START, math.inf
        for lap_number, lap_end in enumerate(lap_ends, 1):
            duration = lap_end - lap_start
            lap_time = f"{int(duration // 60)}:{duration % 60:06.3f}"
            update = {"NumberOfLaps": lap_number, "LastLapTime": {"Value": lap_time}}
            if duration < best:
                best = duration
                update["BestLapTime"] = {"Value": lap_time}
            for sector in range(3):
                sector_update = {"Sectors": {str(sector): {"Value": f"{duration / 3:.3f}"}}}
                records.append((lap_start + duration / 3 * (sector + 1), {"Lines": {number: sector_update}}))
            records.append((lap_end, {"Lines": {number: update}}))
            lap_start = lap_end
    return _stream(sorted(records, key=lambda record: record[0]))


def _position() -> str:
    records = []
    for half_seconds in range(RACE_END * 2):
        seconds = half_seconds / 2
        angle = seconds / 60 * 2 * math.pi
        moving = {
            "Status": "OnTrack",
            "X": round(5000 * math.cos(angle)),
            "Y": round(5000 * math.sin(angle)),
            "Z": round(seconds * 10),
        }
        parked = {"Status": "OffTrack", "X": 100, "Y": 200, "Z": 0}
        entries = {number: moving if driver[5] else parked for number, driver in DRIVERS.items()}
        records.append((seconds, {"Position": [{"Timestamp": _utc(seconds), "Entries": entries}]}))
    return _stream(records, zipped=True)


def _car_data() -> str:
    """Channels: 0 RPM, 2 speed, 3 gear, 4 throttle, 5 brake, 45 DRS."""
    records = []
    for half_seconds in range(RACE_END * 2):
        seconds = half_seconds / 2
        channels = {"0": 11000, "2": 280, "3": 7, "4": 90, "5": 0, "45": 0}
        if 60 <= seconds < 63:
            channels = {"0": 8000, "2": 120, "3": 3, "4": 0, "5": 100, "45": 0}
        cars = {number: {"Channels": channels} for number in DRIVERS}
        records.append((seconds, {"Entries": [{"Utc": _utc(seconds), "Cars": cars}]}))
    return _stream(records, zipped=True)


def _pages() -> dict[str, str]:
    return {
        f"schedule_{YEAR}.json": json.dumps(_schedule()),
        "DriverList.jsonStream": _driver_list(),
        "SessionStatus.jsonStream": _stream(
            [(0, {"Status": "Inactive"}), (RACE_START, {"Status": "Started"}), (RACE_END, {"Status": "Finished"})]
        ),
        "TrackStatus.jsonStream": _stream([(0, {"Status": "1", "Message": "AllClear"})]),
        "LapCount.jsonStream": _stream([(0, {"CurrentLap": 1, "TotalLaps": 2})]),
        "TimingData.jsonStream": _timing_data(),
        "TimingAppData.jsonStream": _stream(
            [
                (0, {"Lines": {number: {"Stints": {"0": {"Compound": "SOFT", "New": "true", "StartLaps": 0}}}}})
                for number, driver in DRIVERS.items()
                if driver[5]
            ]
        ),
        "Position.z.jsonStream": _position(),
        "CarData.z.jsonStream": _car_data(),
    }


class FakeInternet:
    """Answers every request made through `requests`; unknown pages get a 404."""

    def __init__(self) -> None:
        self.pages = _pages()
        self.requested: list[str] = []

    def send(self, adapter: requests.adapters.HTTPAdapter, request: requests.PreparedRequest, **_) -> requests.Response:
        page = request.url.split("?")[0].rsplit("/", 1)[-1]
        self.requested.append(page)
        body = self.pages.get(page)
        raw = HTTPResponse(
            body=io.BytesIO((body or "").encode()),
            status=404 if body is None else 200,
            preload_content=False,
        )
        return adapter.build_response(request, raw)

    def install(self):
        fake = self

        def send(adapter, request, **kwargs):
            return fake.send(adapter, request, **kwargs)

        return mock.patch("requests.adapters.HTTPAdapter.send", send)
