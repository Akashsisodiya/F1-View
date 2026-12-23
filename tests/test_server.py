"""Offline tests for server.py. Run with: python -m unittest

FastF1 is real here; only its internet access is replaced (see fake_f1.py).
"""

from __future__ import annotations

import http.client
import io
import json
import tempfile
import threading
import unittest
from datetime import date
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock

import fastf1
import pandas as pd

import server
from tests.fake_f1 import FASTEST_LAP_END, FASTEST_LAP_START, YEAR, FakeInternet


class OfflineTestCase(unittest.TestCase):
    """Fake internet and throwaway cache folders, shared by each test class."""

    @classmethod
    def setUpClass(cls) -> None:
        folder = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        cls.addClassCleanup(folder.cleanup)
        cls.internet = FakeInternet()
        for patcher in (
            cls.internet.install(),
            mock.patch.object(server, "FASTF1_CACHE_DIR", Path(folder.name) / "fastf1"),
            mock.patch.object(server, "SESSION_CACHE_DIR", Path(folder.name) / "sessions"),
            # Not a terminal, so FastF1 never stops to ask for an F1 TV login.
            mock.patch("sys.stdin", io.StringIO()),
        ):
            patcher.start()
            cls.addClassCleanup(patcher.stop)
        fastf1.set_log_level("CRITICAL")


class SessionLookupTests(OfflineTestCase):
    def test_finds_the_sessions_of_a_day_in_order(self) -> None:
        sessions = server.iter_sessions_for_day(date(2024, 3, 2))

        self.assertEqual([item.session_name for item in sessions], ["Practice 3", "Qualifying"])
        qualifying = sessions[1]
        self.assertEqual((qualifying.year, qualifying.round_number), (2024, 1))
        self.assertEqual(qualifying.event_name, "Example Grand Prix")
        self.assertEqual(qualifying.location, "Testville")
        self.assertEqual(qualifying.country, "Exampleland")
        self.assertEqual(qualifying.session_date, "2024-03-02T19:00:00+03:00")
        self.assertIs(qualifying.telemetry_available, True)

    def test_reports_when_an_event_has_no_telemetry(self) -> None:
        (race,) = server.iter_sessions_for_day(date(2024, 3, 10))
        self.assertIs(race.telemetry_available, False)

    def test_leaves_out_testing(self) -> None:
        self.assertEqual(server.iter_sessions_for_day(date(2024, 2, 21)), [])

    def test_suggests_the_nearest_days_for_an_empty_day(self) -> None:
        nearby = server.find_nearby_sessions(date(2024, 3, 5))

        self.assertEqual(
            [(item["date"], item["sessionName"]) for item in nearby],
            [
                ("2024-03-03", "Race"),
                ("2024-03-02", "Practice 3"),
                ("2024-03-02", "Qualifying"),
                ("2024-03-01", "Practice 1"),
            ],
        )

    def test_recent_sessions_are_newest_first_and_never_in_the_future(self) -> None:
        recent = server.iter_recent_sessions(date(2024, 3, 3), limit=3, years_back=0)
        self.assertEqual([item.session_name for item in recent], ["Race", "Qualifying", "Practice 3"])


class SessionPayloadTests(OfflineTestCase):
    @classmethod
    def setUpClass(cls) -> None:
        super().setUpClass()
        cls.payload = server.build_session_payload(YEAR, 1, "Race")
        cls.drivers = {driver["abbreviation"]: driver for driver in cls.payload["drivers"]}

    def test_describes_the_session(self) -> None:
        self.assertEqual(self.payload["eventName"], "Example Grand Prix")
        self.assertEqual(self.payload["sessionName"], "Race")
        self.assertEqual(self.payload["sessionDate"], "2024-03-03T12:00:00")
        self.assertEqual(self.payload["durationSeconds"], 129.0)
        self.assertEqual(
            self.payload["summary"],
            {"driverCount": 2, "lapCount": 4, "fastestLapDriver": "BBB", "fastestLapSeconds": 57.0},
        )

    def test_describes_the_drivers_and_drops_a_car_that_never_moved(self) -> None:
        self.assertEqual(set(self.drivers), {"AAA", "BBB"})
        driver = {key: self.drivers["BBB"][key] for key in ("number", "name", "broadcastName", "team", "color")}
        self.assertEqual(
            driver,
            {
                "number": "44",
                "name": "Ben Bravo",
                "broadcastName": "B BRAVO",
                "team": "Ferrari",
                "color": "#445566",
            },
        )

    def test_positions_are_averaged_in_steps_and_scaled_to_metres(self) -> None:
        positions = self.drivers["AAA"]["positions"]

        self.assertEqual([row[0] for row in positions[:3]], [0.0, 1.5, 3.0])
        # Samples at 1.5, 2.0 and 2.5 s, whose raw height is 15, 20 and 25.
        _, x, y, z, on_track, active = positions[1]
        self.assertAlmostEqual(x, 488.633, places=2)
        self.assertAlmostEqual(y, 103.867, places=2)
        self.assertEqual((z, on_track, active), (2.0, 1, 1))

    def test_telemetry_is_time_speed_rpm_throttle_brake(self) -> None:
        by_time = {row[0]: row[1:] for row in self.drivers["AAA"]["telemetry"]}
        self.assertEqual(by_time[57.0], [280, 11000, 90, 0])
        self.assertEqual(by_time[60.0], [120, 8000, 0, 100])

    def test_track_is_drawn_from_the_fastest_lap(self) -> None:
        heights = [point[2] for point in self.payload["track"]]
        self.assertAlmostEqual(heights[0], FASTEST_LAP_START, delta=1)
        self.assertAlmostEqual(heights[-1], FASTEST_LAP_END, delta=1)

    def test_second_load_comes_from_the_saved_copy(self) -> None:
        with mock.patch.object(fastf1, "get_session", side_effect=AssertionError("downloaded again")):
            again = server.build_session_payload(YEAR, 1, "Race")
        self.assertEqual(again, json.loads(json.dumps(self.payload)))

    def test_saved_copy_from_an_older_version_is_ignored(self) -> None:
        server.save_processed_session(2023, 1, "Race", {"processingVersion": server.PROCESSING_VERSION - 1})
        self.assertIsNone(server.load_processed_session(2023, 1, "Race"))

    def test_years_before_2018_are_refused(self) -> None:
        with self.assertRaisesRegex(ValueError, "2018 onwards"):
            server.build_session_payload(2017, 1, "Race")


class MissingTelemetryTests(OfflineTestCase):
    def test_session_without_telemetry_is_a_clear_error(self) -> None:
        for page in list(self.internet.pages):
            if page.endswith(".jsonStream"):
                del self.internet.pages[page]
        with self.assertRaisesRegex(ValueError, "position"):
            server.build_session_payload(YEAR, 1, "Race")


class DataShapingTests(unittest.TestCase):
    def test_parked_car_is_on_track_but_not_active(self) -> None:
        frame = pd.DataFrame(
            {
                "SessionTime": pd.to_timedelta([0, 2, 4], unit="s"),
                "X": [10.0] * 3,
                "Y": [20.0] * 3,
                "Z": [0.0] * 3,
                "Status": ["OnTrack"] * 3,
            }
        )
        rows = server.build_driver_positions(frame)
        self.assertEqual([row[4:] for row in rows], [[1, 0]] * 3)

    def test_missing_telemetry_channels_become_zero(self) -> None:
        frame = pd.DataFrame({"SessionTime": pd.to_timedelta([0], unit="s"), "Speed": [200]})
        self.assertEqual(server.build_driver_telemetry(frame), [[0.0, 200, 0, 0, 0]])


class HttpTests(OfflineTestCase):
    @classmethod
    def setUpClass(cls) -> None:
        super().setUpClass()
        quiet = mock.patch.object(server.AppHandler, "log_message", lambda *args: None)
        quiet.start()
        cls.addClassCleanup(quiet.stop)
        web = ThreadingHTTPServer(("127.0.0.1", 0), server.AppHandler)
        cls.port = web.server_address[1]
        cls.addClassCleanup(web.server_close)
        cls.addClassCleanup(web.shutdown)
        threading.Thread(target=web.serve_forever, daemon=True).start()

    def get(self, path: str) -> tuple[int, dict]:
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=60)
        self.addCleanup(connection.close)
        connection.request("GET", path)
        response = connection.getresponse()
        return response.status, json.loads(response.read())

    def test_day(self) -> None:
        status, body = self.get("/api/day?date=2024-03-03")
        self.assertEqual(status, 200)
        self.assertEqual([item["session_name"] for item in body["sessions"]], ["Race"])
        self.assertEqual(body["nearby"], [])

    def test_session(self) -> None:
        status, body = self.get(f"/api/session?year={YEAR}&round=1&session=Race")
        self.assertEqual(status, 200)
        self.assertEqual(len(body["drivers"]), 2)

    def test_bad_requests(self) -> None:
        for path in ("/api/day", "/api/day?date=tomorrow", "/api/session?year=2024&round=1", "/api/recent?date="):
            with self.subTest(path):
                status, body = self.get(path)
                self.assertEqual(status, 400)
                self.assertTrue(body["error"])

    def test_year_before_2018(self) -> None:
        status, body = self.get("/api/session?year=2017&round=1&session=Race")
        self.assertEqual(status, 422)
        self.assertIn("2018 onwards", body["error"])


if __name__ == "__main__":
    unittest.main()
