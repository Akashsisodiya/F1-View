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
            mock.patch.object(server, "RACE_SEASONS", (YEAR,)),
            mock.patch.object(server, "SESSION_CACHE_DIR", Path(folder.name) / "sessions"),
            # Not a terminal, so FastF1 never stops to ask for an F1 TV login.
            mock.patch("sys.stdin", io.StringIO()),
        ):
            patcher.start()
            cls.addClassCleanup(patcher.stop)
        fastf1.set_log_level("CRITICAL")


class RaceListTests(OfflineTestCase):
    def test_lists_only_races_with_telemetry(self) -> None:
        # Leaves out testing, every other session, and round 2, which has no telemetry.
        self.assertEqual(
            server.list_races(),
            [{"year": YEAR, "round": 1, "eventName": "Example Grand Prix", "isSaved": False}],
        )

    def test_leaves_out_races_that_have_not_started(self) -> None:
        before_the_race = pd.Timestamp("2024-03-03T11:59:00Z")
        with mock.patch.object(pd.Timestamp, "now", return_value=before_the_race):
            self.assertEqual(server.list_races(), [])

    def test_marks_a_race_that_is_saved(self) -> None:
        server.save_processed_session(YEAR, 1, "Race", {})
        self.addCleanup(server.session_cache_path(YEAR, 1, "Race").unlink)
        self.assertIs(server.list_races()[0]["isSaved"], True)


class SessionPayloadTests(OfflineTestCase):
    @classmethod
    def setUpClass(cls) -> None:
        super().setUpClass()
        cls.payload = server.build_session_payload(YEAR, 1, "Race", server.SessionLoad())
        cls.drivers = {driver["abbreviation"]: driver for driver in cls.payload["drivers"]}

    def test_describes_the_session(self) -> None:
        self.assertEqual(self.payload["eventName"], "Example Grand Prix")
        self.assertEqual(self.payload["sessionName"], "Race")
        self.assertEqual(self.payload["sessionDate"], "2024-03-03T12:00:00+00:00")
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
            again = server.build_session_payload(YEAR, 1, "Race", server.SessionLoad())
        self.assertEqual(again, json.loads(json.dumps(self.payload)))

    def test_saved_copy_from_an_older_version_is_ignored(self) -> None:
        server.save_processed_session(2023, 1, "Race", {"processingVersion": server.PROCESSING_VERSION - 1})
        self.assertIsNone(server.load_processed_session(2023, 1, "Race"))

    def test_years_before_2018_are_refused(self) -> None:
        with self.assertRaisesRegex(ValueError, "2018 onwards"):
            server.build_session_payload(2017, 1, "Race", server.SessionLoad())


class MissingTelemetryTests(OfflineTestCase):
    def test_session_without_telemetry_asks_for_a_sign_in(self) -> None:
        for page in list(self.internet.pages):
            if page.endswith(".jsonStream"):
                del self.internet.pages[page]
        with self.assertRaisesRegex(server.SignInRequiredError, "not signed in"):
            server.build_session_payload(YEAR, 1, "Race", server.SessionLoad())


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

    def test_races(self) -> None:
        status, body = self.get("/api/races")
        self.assertEqual(status, 200)
        self.assertEqual([race["eventName"] for race in body["races"]], ["Example Grand Prix"])

    def test_session(self) -> None:
        path = f"/api/session?year={YEAR}&round=1&session=Race"
        status, body = self.get(path)
        while status == 202:
            self.assertEqual(body["status"], "loading")
            status, body = self.get(path)
        self.assertEqual(status, 200)
        self.assertEqual(len(body["drivers"]), 2)

    def test_bad_requests(self) -> None:
        for path in ("/api/session?year=2024&round=1", "/api/session?round=1&session=Race"):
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
