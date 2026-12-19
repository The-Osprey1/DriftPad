"""
test_protocol_device.py - The serial protocol of the real firmware, end to end.

Scope: production C++ executed on the host. The whole firmware image (main.cpp and every module it
links; only the OLED is a stub) runs on host fakes: commands are fed into the fake USB serial port
and assertions are made on the JSON lines it sends back and on the sensing engine's effective
settings. This replaces the old Python MockSerialCommandParser as the evidence for the protocol.

Each regression scenario is also run against the pre-fix firmware (commit e2031e2) and must show
the defect there. Those checks skip in a shallow clone without that commit.
"""

import ctypes
import json
import random
import re
import sys
import unittest
from pathlib import Path
from typing import Any, Tuple

TESTS_DIR = Path(__file__).resolve().parent
if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))

import device_host as dh


def _errors(replies, code=None):
    return [r for r in replies if r.get("status") == "error" and (code is None or r.get("code") == code)]


# ---------------------------------------------------------------------------------------------
# Scenarios: each returns (observed, correct)
# ---------------------------------------------------------------------------------------------

def sc_actuation_floor_reported_equals_engine(d: dh.Device) -> Tuple[Any, Any]:
    """0.10 mm is below the sensing floor. Whatever the device does, the actuation it reports
    must be the one the sensing engine actually uses."""
    d.replies("SET_ACTUATION 0.10")
    reported = round(d.config()["actuation"], 2)
    engine = round(d.lib.engine_actuation(), 2)
    return reported, engine


def sc_invalid_bool_is_rejected(d: dh.Device) -> Tuple[Any, Any]:
    replies = d.replies("SET_RT_ENABLE abc")
    return (bool(d.lib.engine_rt_enabled()), len(_errors(replies)) == 1), (True, True)


def sc_extra_argument_is_rejected(d: dh.Device) -> Tuple[Any, Any]:
    replies = d.replies("SET_LAYER 1 junk")
    return (d.lib.active_layer(), len(_errors(replies)) == 1), (0, True)


def sc_trailing_junk_number_is_rejected(d: dh.Device) -> Tuple[Any, Any]:
    replies = d.replies("SET_RT_SENS 0.3x")
    return (round(d.lib.engine_rt_sens(), 2), len(_errors(replies)) == 1), (0.20, True)


def sc_malformed_command_gets_one_reply(d: dh.Device) -> Tuple[Any, Any]:
    return len(d.replies("SET_KEY 0 0 abc")), 1


def sc_overlong_line_is_not_executed(d: dh.Device) -> Tuple[Any, Any]:
    line = "SET_LAYER 2" + " " * 150 + "x"          # 162 bytes: longer than any accepted line
    replies = d.replies(line)
    return (d.lib.active_layer(), len(_errors(replies)) == 1), (0, True)


def sc_label_rule_is_shared(d: dh.Device) -> Tuple[Any, Any]:
    """"N/" is a valid label by the shared rule (tests/fixtures/label_vectors.json)."""
    d.replies("SET_KEY 1 5 220 N/")
    label = d.config()["layers"][1][5]["label"]
    return label, "N/"


def sc_request_id_is_echoed(d: dh.Device) -> Tuple[Any, Any]:
    replies = d.replies("@7 PING")
    ok = [r for r in replies if r.get("id") == "7" and r.get("status") == "ok"]
    return len(ok), 1


def sc_setting_changes_do_not_write_flash(d: dh.Device) -> Tuple[Any, Any]:
    """A slider drag sends many SET commands; none of them may commit flash (only SAVE does)."""
    before = d.lib.flash_writes()
    for i in range(10):
        d.replies(f"SET_ACTUATION {1.20 + 0.05 * i:.2f}")
    return d.lib.flash_writes() - before, 0


DEFECT_SCENARIOS = [
    sc_actuation_floor_reported_equals_engine, sc_invalid_bool_is_rejected,
    sc_extra_argument_is_rejected, sc_trailing_junk_number_is_rejected,
    sc_malformed_command_gets_one_reply, sc_overlong_line_is_not_executed,
    sc_label_rule_is_shared, sc_request_id_is_echoed, sc_setting_changes_do_not_write_flash,
]


class TestPreFixProtocolDefects(unittest.TestCase):
    """Each protocol regression scenario, run on the pre-fix firmware (e2031e2), shows the defect."""

    @classmethod
    def setUpClass(cls):
        cls.lib = dh.prefix_device()

    def test_every_scenario_exposes_a_defect_before_the_fix(self):
        for scenario in DEFECT_SCENARIOS:
            with self.subTest(scenario=scenario.__name__):
                d = dh.Device(self.lib)
                observed, correct = scenario(d)
                self.assertNotEqual(observed, correct,
                                    f"{scenario.__name__} does not expose a defect in the pre-fix revision")


LIMITS_H = TESTS_DIR.parent / "firmware" / "include" / "settings_limits.h"
LABEL_VECTORS = json.loads((TESTS_DIR / "fixtures" / "label_vectors.json").read_text(encoding="utf-8"))


def _limit(name: str) -> int:
    m = re.search(name + r"\s*=\s*(\d+)", LIMITS_H.read_text(encoding="utf-8"))
    assert m, name
    return int(m.group(1))


class TestProtocolDevice(unittest.TestCase):
    """The current firmware, whole image on the host, through its serial port."""

    @classmethod
    def setUpClass(cls):
        cls.lib = dh.current_device()

    def setUp(self):
        self.lib.reset_flash()
        # An untouched pad: every sensor at its rest reading. The mux fake powers up at 0, which
        # the firmware rightly treats as railed sensors; without this the result would depend on
        # key positions an earlier test left behind in the shared library.
        for k in range(16):
            self.lib.set_travel(k, 0.0)
        self.d = dh.Device(self.lib)

    def one(self, line: str) -> dict:
        replies = self.d.replies(line)
        self.assertEqual(len(replies), 1, f"{line!r} produced {len(replies)} replies: {replies}")
        return replies[0]

    def test_busy_display_request_does_not_replace_the_pending_ticket(self):
        for _ in range(3):
            self.assertEqual(self.one("OLED_SCAN")["status"], "ok")
        self.lib.oled_stub_stall(1)
        try:
            self.assertEqual(self.d.replies("@first OLED_TEST"), [])
            busy = self.one("@second OLED_SCAN")
            self.assertEqual((busy["id"], busy["code"], busy["pending"]),
                             ("second", "busy", "OLED_TEST"))
        finally:
            self.lib.oled_stub_stall(0)
        self.d.run(100)
        replies = [j for j in self.d.json_lines(self.d.drain()) if "status" in j]
        self.assertEqual([(r["id"], r["status"]) for r in replies], [("first", "ok")])

    def test_display_actions_report_applied_state_without_changing_configuration(self):
        # This exercises the real serial commands and packed status schema. The separate
        # OLED host suite exercises core 1's actual renderer and shuffled playlist.
        before = self.d.config()
        self.assertIn("display_status", self.one("INFO")["features"])
        self.assertEqual(self.one("ANIM")["status"], "ok")
        display = self.one("INFO")["display"]
        self.assertEqual(display, {"available": True, "mode": "screensaver",
                                   "animation": 0, "shuffle": True, "dimmed": False})
        for command in ("PING", "STATUS", "GET_CONFIG", "INFO"):
            self.one(command)
            self.assertEqual(self.one("INFO")["display"], display,
                             f"read-only {command} woke the display")
        self.one("ANIM 4")
        fixed = self.one("STATUS")["display"]
        self.assertEqual((fixed["animation"], fixed["shuffle"]), (4, False))
        self.one("SLEEP")
        sleep = self.one("INFO")["display"]
        self.assertEqual((sleep["mode"], sleep["animation"], sleep["shuffle"]),
                         ("sleep", -1, False))
        self.one("SCREENSAVER")
        self.assertEqual(self.one("INFO")["display"], fixed)
        self.one("WAKE")
        screen = self.one("STATUS")["display"]
        self.assertEqual((screen["mode"], screen["animation"], screen["shuffle"]),
                         ("screen", -1, False))
        self.assertEqual(self.d.config(), before)

    def test_disconnected_host_does_not_receive_an_old_deferred_reply_on_reconnect(self):
        self.lib.oled_stub_stall(1)
        try:
            self.assertEqual(self.d.replies("@old OLED_SCAN"), [])
            self.lib.serial_fake_set_dtr(0)
            self.d.run(100)
        finally:
            self.lib.oled_stub_stall(0)
        self.d.run(100)
        self.lib.serial_fake_set_dtr(1)
        replies = self.d.replies("@new PING")
        self.assertEqual([(r["id"], r["status"]) for r in replies], [("new", "ok")])

    # -- the regression scenarios -------------------------------------------------------------

    def test_regression_scenarios_are_correct(self):
        for scenario in DEFECT_SCENARIOS:
            with self.subTest(scenario=scenario.__name__):
                self.lib.reset_flash()
                observed, correct = scenario(dh.Device(self.lib))
                self.assertEqual(observed, correct)

    # -- identification and limits ------------------------------------------------------------

    def test_info_identifies_device_and_reports_the_one_set_of_limits(self):
        info = self.one("@a1 INFO")
        self.assertEqual(info["id"], "a1")
        self.assertEqual((info["device"], info["protocol"]), ("DriftPad", 2))
        self.assertRegex(info["fw"], r"^\d+\.\d+\.\d+")
        lim = info["limits"]
        self.assertEqual(lim["actuation"]["min"], _limit("ACTUATION_MIN_CMM") / 100)
        self.assertEqual(lim["actuation"]["max"], _limit("ACTUATION_MAX_CMM") / 100)
        self.assertEqual(lim["actuation"]["default"], _limit("ACTUATION_DEFAULT_CMM") / 100)
        self.assertEqual(lim["rt_sens"]["min"], _limit("RT_SENS_MIN_CMM") / 100)
        self.assertEqual(lim["rt_sens"]["max"], _limit("RT_SENS_MAX_CMM") / 100)
        self.assertEqual(lim["line_max"], _limit("LINE_MAX_LEN"))
        for key in ("calibration", "output", "settings", "build", "features", "uptime_ms"):
            self.assertIn(key, info)
        self.assertFalse(info["output"]["enabled"], "keyboard output must start disabled")

    def test_limits_are_enforced_at_both_ends(self):
        lo, hi = _limit("ACTUATION_MIN_CMM"), _limit("ACTUATION_MAX_CMM")
        for cmm, ok in ((lo - 1, False), (lo, True), (hi, True), (hi + 1, False)):
            r = self.one(f"SET_ACTUATION {cmm // 100}.{cmm % 100:02d}")
            self.assertEqual(r["status"] == "ok", ok, r)
            if ok:
                self.assertEqual(round(r["actuation"] * 100), cmm)
                self.assertAlmostEqual(self.lib.engine_actuation(), cmm / 100, places=4)
        lo, hi = _limit("RT_SENS_MIN_CMM"), _limit("RT_SENS_MAX_CMM")
        for cmm, ok in ((lo - 1, False), (lo, True), (hi, True), (hi + 1, False)):
            r = self.one(f"SET_RT_SENS {cmm // 100}.{cmm % 100:02d}")
            self.assertEqual(r["status"] == "ok", ok, r)
            if ok:
                self.assertAlmostEqual(self.lib.engine_rt_sens(), cmm / 100, places=4)

    def test_encoder_reaches_exactly_the_protocol_limits(self):
        # MenuMode order: 0 = RT sensitivity, 1 = actuation
        for _ in range(60):
            self.lib.vd_encoder_apply(1, -1)
        self.assertAlmostEqual(self.lib.engine_actuation(), _limit("ACTUATION_MIN_CMM") / 100, places=4)
        for _ in range(60):
            self.lib.vd_encoder_apply(1, +1)
        self.assertAlmostEqual(self.lib.engine_actuation(), _limit("ACTUATION_MAX_CMM") / 100, places=4)
        for _ in range(60):
            self.lib.vd_encoder_apply(0, -1)
        self.assertAlmostEqual(self.lib.engine_rt_sens(), _limit("RT_SENS_MIN_CMM") / 100, places=4)
        for _ in range(60):
            self.lib.vd_encoder_apply(0, +1)
        self.assertAlmostEqual(self.lib.engine_rt_sens(), _limit("RT_SENS_MAX_CMM") / 100, places=4)
        self.assertEqual(round(self.d.config()["rt_sens"] * 100), _limit("RT_SENS_MAX_CMM"))

    # -- strict parsing -----------------------------------------------------------------------

    def test_malformed_numbers_are_rejected_and_change_nothing(self):
        for bad in ("abc", "1.", ".5", "1.234", "-1", "+1", "1e0", "0x1", "1,5", "nan", "1.2.3", "0.3x"):
            with self.subTest(value=bad):
                r = self.one(f"SET_RT_SENS {bad}")
                self.assertEqual((r["status"], r["code"]), ("error", "bad_number"))
                self.assertAlmostEqual(self.lib.engine_rt_sens(), 0.20, places=4)
        for bad in ("2", "on2", "yes", "-1"):
            with self.subTest(bool_value=bad):
                r = self.one(f"SET_RT_ENABLE {bad}")
                self.assertEqual(r["status"], "error")
                self.assertTrue(self.lib.engine_rt_enabled())

    def test_argument_counts_are_exact(self):
        for line in ("SET_LAYER", "SET_LAYER 1 2", "SET_KEY 0 0", "SET_KEY 0 0 4 AB 1 X", "PING x",
                     "SAVE now", "SET_ACTUATION 1 2", "SET_RT_SENS"):
            with self.subTest(line=line):
                self.assertEqual(self.one(line)["code"], "bad_arguments")
        self.assertEqual(self.lib.active_layer(), 0)

    def test_every_request_gets_exactly_one_reply_with_its_id(self):
        verbs = ["PING", "INFO", "GET_CONFIG", "STATUS", "SET_ACTUATION", "SET_RT_SENS", "SET_RT_ENABLE",
                 "SET_LAYER", "SET_KEY", "SET_HID", "REVERT", "RESET", "SIM", "SCAN_RATE", "TIMING", "RAW",
                 "FULLSCREEN", "WAKE", "OLED_SCAN", "NOPE", "set_layer", "Ping"]
        args = ["", "0", "1", "1.25", "0.10", "abc", "2 3", "0 0 4", "0 0 4 A", "OFF", "RESET", "-1", "99999999999"]
        rng = random.Random(1)
        for n in range(150):
            line = f"@q{n} {rng.choice(verbs)} {rng.choice(args)}".rstrip()
            replies = self.d.replies(line)
            self.assertEqual(len(replies), 1, f"{line!r}: {replies}")
            self.assertEqual(replies[0]["id"], f"q{n}")
            self.assertIn(replies[0]["status"], ("ok", "error"))
            self.assertIn("cmd", replies[0])
        self.one("SIM OFF")

    def test_overlong_and_control_character_lines_are_discarded(self):
        r = self.one("@x9 SET_LAYER 2" + " " * 150 + "x")
        self.assertEqual((r["code"], r.get("id")), ("line_too_long", "x9"))
        self.d.send_raw(b"SET_LAYER\x012\n")
        self.d.run(200)
        got = [j for j in self.d.json_lines(self.d.drain()) if "status" in j]
        self.assertEqual([j["code"] for j in got], ["bad_request"])
        self.assertEqual(self.lib.active_layer(), 0)
        self.assertEqual(self.one("SET_LAYER 2")["active_layer"], 2)   # the stream recovered

    def test_unrelated_lines_never_carry_a_request_id(self):
        self.one("STREAM 1 60")
        self.d.send_raw(b"@z1 PING\n")
        self.d.run(600)
        lines = self.d.json_lines(self.d.drain())
        self.assertEqual(len([j for j in lines if j.get("id") == "z1"]), 1)
        telemetry = [j for j in lines if j.get("type") == "telemetry"]
        self.assertTrue(telemetry)
        for j in telemetry:
            self.assertNotIn("status", j)
            self.assertNotIn("id", j)
        self.one("STREAM 0")

    # -- labels -------------------------------------------------------------------------------

    def test_label_rule_matches_the_shared_vectors(self):
        out = ctypes.create_string_buffer(8)
        for v in LABEL_VECTORS["vectors"]:
            with self.subTest(label=v["in"]):
                ok = self.lib.vd_normalize_label(v["in"].encode("utf-8"), out)
                if v["out"] is None:
                    self.assertEqual(ok, 0)
                else:
                    self.assertEqual((ok, out.value.decode()), (1, v["out"]))

    def test_labels_over_the_protocol_are_normalised_or_rejected(self):
        for v in LABEL_VECTORS["vectors"]:
            label = v["in"]
            if not label or label != label.strip() or " " in label or any(ord(c) < 0x20 or ord(c) == 0x7F for c in label):
                continue    # not one protocol token (control bytes are rejected by the line reader)
            with self.subTest(label=label):
                r = self.one("SET_KEY 2 3 97 " + label)
                if v["out"] is None:
                    self.assertEqual(r["code"], "invalid_label")
                else:
                    self.assertEqual(r["label"], v["out"])
                    self.assertEqual(self.d.config()["layers"][2][3]["label"], v["out"])

    # -- apply, persist, revert ---------------------------------------------------------------

    def test_apply_then_save_then_reboot_restores_effective_values(self):
        self.assertTrue(self.one("SET_ACTUATION 2.35")["dirty"])
        self.one("SET_RT_SENS 0.45")
        self.one("SET_RT_ENABLE 0")
        self.one("SET_KEY 1 6 216 L2")
        self.one("SET_LAYER 1")
        before = self.d.config()
        self.assertTrue(before["dirty"])
        commits = self.lib.flash_writes()
        saved = self.one("SAVE")
        self.assertEqual((saved["status"], saved["persisted"], saved["dirty"]), ("ok", True, False))
        self.assertEqual(self.lib.flash_writes(), commits + 1)
        after = dh.Device(self.lib).config()     # power cycle over the same flash
        for k in ("actuation", "rt_sens", "rt_enabled", "active_layer", "layers"):
            self.assertEqual(after[k], before[k], k)
        self.assertFalse(after["dirty"])
        self.assertAlmostEqual(self.lib.engine_actuation(), 2.35, places=4)
        self.assertEqual(self.lib.vd_engine_code(6), 216)   # layer 1 is active after boot

    def test_unsaved_changes_are_lost_on_power_cycle_and_revert_restores_saved(self):
        self.one("SET_ACTUATION 1.50")
        self.one("SAVE")
        self.one("SET_ACTUATION 3.00")
        r = self.one("REVERT")
        self.assertEqual((r["status"], r["dirty"]), ("ok", False))
        self.assertEqual(self.d.config()["actuation"], 1.5)
        self.one("SET_ACTUATION 3.00")
        self.assertEqual(dh.Device(self.lib).config()["actuation"], 1.5)

    def test_revert_without_saved_settings_is_refused(self):
        self.assertEqual(self.one("REVERT")["code"], "not_allowed")

    def test_reset_applies_defaults_without_saving(self):
        self.one("SET_ACTUATION 2.00")
        self.one("SAVE")
        commits = self.lib.flash_writes()
        r = self.one("RESET")
        self.assertEqual((r["applied"], r["persisted"], r["dirty"]), (True, False, True))
        self.assertEqual(self.d.config()["actuation"], 1.2)
        self.assertEqual(self.lib.flash_writes(), commits)

    def test_saving_unchanged_settings_still_verifies(self):
        self.one("SAVE")
        r = self.one("SAVE")
        self.assertEqual((r["status"], r["persisted"]), ("ok", True))

    # -- keyboard output through the whole firmware -------------------------------------------

    def _host(self):
        buf = (ctypes.c_uint8 * 7)()
        self.lib.usbfake_host_state(buf)
        return buf[0], frozenset(k for k in buf[1:7] if k)

    def test_output_is_off_at_boot_and_hid_command_controls_it(self):
        self.lib.vd_set_travel(1, 2.5)       # key 1 = '7' on the numpad layer
        self.d.run(300)
        self.assertEqual(self._host(), (0, frozenset()))
        self.lib.vd_set_travel(1, 0.0)
        self.d.run(300)
        # Uncalibrated: normal enabling is refused (prototype safety); FORCE is for bench tests
        r = self.one("SET_HID 1")
        self.assertEqual((r["status"], r["code"], r["calibration"]), ("error", "calibration_required", "missing"))
        r = self.one("SET_HID 1 FORCE")
        self.assertEqual((r["hid_output"], r["output"]["enabled"], r["output"]["reason"]), (True, True, "forced"))
        self.lib.vd_set_travel(1, 2.5)
        self.d.run(300)
        self.assertEqual(self._host(), (0, frozenset({0x24})))   # usage of '7'
        # remap while held through the protocol: the captured key is released
        self.one("SET_KEY 0 1 98 B")
        self.lib.vd_set_travel(1, 0.0)
        self.d.run(300)
        self.assertEqual(self._host(), (0, frozenset()))
        self.one("SET_HID 0")

    def test_bootsel_replies_before_rebooting_and_drops_output(self):
        self.one("SET_HID 1 FORCE")
        r = self.one("BOOTSEL")
        self.assertTrue(r["bootsel"])
        self.assertEqual(self.lib.rp2040_fake_bootloader_requests(), 1)
        self.assertEqual(self.lib.vd_output_enabled(), 0)

    # -- bounded output -----------------------------------------------------------------------

    def test_output_never_outruns_a_slow_host(self):
        self.lib.serial_fake_set_tx_space(24)     # the CDC FIFO takes 24 bytes per call
        before = self.lib.serial_fake_writes_when_full()
        replies = self.d.replies("GET_CONFIG", iterations=3000)
        self.lib.serial_fake_set_tx_space(4096)
        self.assertEqual([r["type"] for r in replies], ["config"])
        self.assertEqual(self.lib.serial_fake_writes_when_full(), before,
                         "firmware wrote more than the host FIFO could take (would block the scan)")

    def test_telemetry_stops_when_the_host_closes_the_port(self):
        self.one("STREAM 1 30")
        self.d.run(2000)
        frames = [j for j in self.d.json_lines(self.d.drain()) if j.get("type") == "telemetry"]
        self.assertGreaterEqual(len(frames), 3)
        self.lib.serial_fake_set_dtr(0)
        self.d.run(100)
        self.lib.serial_fake_set_dtr(1)
        self.d.drain()
        self.d.run(2000)
        frames = [j for j in self.d.json_lines(self.d.drain()) if j.get("type") == "telemetry"]
        self.assertEqual(frames, [], "telemetry kept streaming into a closed session")

    def test_telemetry_reports_the_knob_pins_and_counts(self):
        A, B, SW = 20, 21, 2   # firmware/include/pins.h
        for pin in (A, B, SW):
            self.lib.pin_fake_set(pin, 1)
        self.assertIn("encoder_status", self.one("INFO")["features"])
        self.one("STREAM 1 60")

        def knob() -> dict:
            self.d.drain()
            self.d.run(400)
            frames = [j for j in self.d.json_lines(self.d.drain()) if j.get("type") == "telemetry"]
            self.assertTrue(frames, "no telemetry frame")
            return frames[-1]["knob"]

        rest = knob()
        self.assertEqual((rest["a"], rest["b"], rest["sw"]), (1, 1, 1), "pulled-up pins read HIGH at rest")
        for a, b in [(0, 1), (0, 0), (1, 0), (1, 1)]:   # one detent clockwise
            self.lib.pin_fake_set(A, a)
            self.lib.pin_fake_set(B, b)
            self.d.run(20)
        turned = knob()
        # encoder.cpp REVERSE_DIRECTION: this board counts that order as counter-clockwise
        reversed_knob = "REVERSE_DIRECTION = true" in (TESTS_DIR.parent / "firmware" / "src" / "encoder.cpp").read_text()
        self.assertEqual(turned["steps"] - rest["steps"], -4 if reversed_knob else 4,
                         "one detent is four quadrature steps")

        self.lib.pin_fake_set(SW, 0)
        held = knob()   # 40 ms of fake time, past the 25 ms debounce
        self.assertEqual(held["sw"], 0)
        self.lib.pin_fake_set(SW, 1)
        released = knob()
        self.assertEqual((released["sw"], released["presses"] - rest["presses"]), (1, 1))
        self.one("STREAM 0")

    def test_raw_capture_arrives_in_bounded_chunks(self):
        r = self.one("RAW 3")
        self.assertEqual(r["samples"], 1000)
        self.d.run(15000)
        chunks = [j for j in self.d.json_lines(self.d.drain()) if j.get("type") == "raw"]
        self.assertEqual(sum(len(c["samples"]) for c in chunks), 1000)
        self.assertEqual([c["offset"] for c in chunks], list(range(0, 1000, 100)))

    def test_sim_is_reported_and_never_types(self):
        self.one("SET_HID 1 FORCE")
        r = self.one("SIM 4 3.00")
        self.assertEqual((r["type"], r["key"], r["pressed"]), ("sim_event", 4, True))
        self.d.run(200)
        self.assertEqual(self._host(), (0, frozenset()))
        self.one("SIM OFF")
        self.one("SET_HID 0")


class TestKeyCombinations(unittest.TestCase):
    """SET_KEY's optional mods value: modifiers the key holds with its own action (Ctrl+C)."""

    CTRL, SHIFT = 0x01, 0x02
    USAGE_C, USAGE_V = 0x06, 0x19

    @classmethod
    def setUpClass(cls):
        cls.lib = dh.current_device()

    def setUp(self):
        self.lib.reset_flash()
        for k in range(16):
            self.lib.set_travel(k, 0.0)
        self.d = dh.Device(self.lib)

    def one(self, line: str) -> dict:
        replies = self.d.replies(line)
        self.assertEqual(len(replies), 1, f"{line!r} produced {replies}")
        return replies[0]

    def host(self) -> Tuple[int, list]:
        out = (ctypes.c_uint8 * 7)()
        self.lib.usbfake_host_state(out)
        return out[0], [u for u in list(out)[1:] if u]

    def press(self, key: int, down: bool) -> None:
        self.lib.set_travel(key, 3.0 if down else 0.0)
        self.d.run(500)

    def test_mods_are_stored_reported_and_default_to_a_plain_key(self):
        r = self.one("SET_KEY 0 3 99 COPY 1")
        self.assertEqual((r["status"], r["code"], r["label"], r["mods"]), ("ok", 99, "COPY", 1))
        self.assertEqual(self.d.config()["layers"][0][3]["mods"], 1)
        self.assertEqual(self.one("SET_KEY 0 3 99 C")["mods"], 0, "no mods value sets a plain key")
        self.assertIn("key_modifiers", self.one("INFO")["features"])

    def test_mods_outside_ctrl_shift_alt_win_are_rejected(self):
        for value in ("16", "-1", "x"):
            with self.subTest(mods=value):
                r = self.one(f"SET_KEY 0 3 99 C {value}")
                self.assertEqual(r["status"], "error")
        self.assertEqual(self.d.config()["layers"][0][3]["mods"], 0)

    def test_a_combination_holds_its_modifiers_with_the_key(self):
        self.one("SET_HID 1 FORCE")
        self.one("SET_KEY 0 3 99 C 3")                 # Ctrl+Shift+c on key 3
        self.press(3, True)
        self.assertEqual(self.host(), (self.CTRL | self.SHIFT, [self.USAGE_C]))
        self.press(3, False)
        self.assertEqual(self.host(), (0, []), "releasing the key releases its modifiers")

    def test_a_shared_modifier_stays_down_until_its_last_key_is_released(self):
        self.one("SET_HID 1 FORCE")
        self.one("SET_KEY 0 3 99 C 1")                 # Ctrl+c
        self.one("SET_KEY 0 7 118 V 1")                # Ctrl+v
        self.press(3, True)
        self.press(7, True)
        self.assertEqual(self.host(), (self.CTRL, [self.USAGE_C, self.USAGE_V]))
        self.press(3, False)
        self.assertEqual(self.host(), (self.CTRL, [self.USAGE_V]), "Ctrl is still held for Ctrl+v")
        self.press(7, False)
        self.assertEqual(self.host(), (0, []))

    def test_modifiers_with_no_key_make_a_modifier_key(self):
        self.one("SET_HID 1 FORCE")
        self.one("SET_KEY 0 3 0 CS 3")                 # None + Ctrl+Shift
        self.press(3, True)
        self.assertEqual(self.host(), (self.CTRL | self.SHIFT, []))
        self.press(3, False)
        self.assertEqual(self.host(), (0, []))


class TestMediaKeys(unittest.TestCase):
    """Codes 16 to 21 make a key a media key: one tap of a HID consumer usage for each press."""

    CODES = {16: 0xCD, 17: 0xB5, 18: 0xB6, 19: 0xE2, 20: 0xEA, 21: 0xE9}   # play/pause, next, previous, mute, volume down, up
    PLAY, PLAY_USAGE = 16, 0xCD

    @classmethod
    def setUpClass(cls):
        cls.lib = dh.current_device()

    def setUp(self):
        self.lib.reset_flash()
        for k in range(16):
            self.lib.set_travel(k, 0.0)
        self.d = dh.Device(self.lib)

    def one(self, line):
        replies = self.d.replies(line)
        self.assertEqual(len(replies), 1, f"{line!r}: {replies}")
        return replies[0]

    def press(self, key: int, down: bool) -> None:
        self.lib.set_travel(key, 3.0 if down else 0.0)
        self.d.run(500)

    def media(self) -> list:
        return [self.lib.usbfake_media_log_entry(i) for i in range(self.lib.usbfake_media_log_len())]

    def keyboard(self):
        buf = (ctypes.c_uint8 * 7)()
        self.lib.usbfake_host_state(buf)
        return buf[0], [k for k in list(buf)[1:] if k]

    def test_the_feature_is_advertised(self):
        self.assertIn("media_keys", self.one("INFO")["features"])

    def test_each_media_code_taps_its_usage_once_per_press(self):
        self.one("SET_HID 1 FORCE")
        for code, usage in self.CODES.items():
            with self.subTest(code=code):
                self.assertEqual(self.one(f"SET_KEY 0 11 {code} M")["status"], "ok")
                before = len(self.media())
                self.press(11, True)
                self.press(11, False)
                self.assertEqual(self.media()[before:], [usage, 0], "pressed and released on the host, once")
                self.assertEqual(self.keyboard(), (0, []), "no keyboard key goes with it")

    def test_holding_a_media_key_does_not_repeat_it(self):
        self.one("SET_HID 1 FORCE")
        self.one(f"SET_KEY 0 11 {self.PLAY} PLAY")
        self.press(11, True)
        self.d.run(20000)
        self.assertEqual(self.media(), [self.PLAY_USAGE, 0])
        self.assertEqual(self.lib.usbfake_media_held(), 0)

    def test_a_held_media_key_counts_as_active_until_it_is_released(self):
        self.one("SET_HID 1 FORCE")
        self.one(f"SET_KEY 0 11 {self.PLAY} PLAY")
        self.press(11, True)
        self.assertEqual(self.one("INFO")["output"]["active_keys"], [11])
        self.press(11, False)
        self.assertEqual(self.one("INFO")["output"]["active_keys"], [])

    def test_a_media_key_leaves_a_held_key_down(self):
        self.one("SET_HID 1 FORCE")
        self.one("SET_KEY 0 3 99 C")
        self.one(f"SET_KEY 0 11 {self.PLAY} PLAY")
        self.press(3, True)
        self.press(11, True)
        self.press(11, False)
        self.assertEqual(self.media(), [self.PLAY_USAGE, 0])
        self.assertEqual(self.keyboard(), (0, [0x06]), "c is still held")
        self.press(3, False)

    def test_modifiers_are_held_with_a_media_key(self):
        self.one("SET_HID 1 FORCE")
        self.one(f"SET_KEY 0 11 {self.PLAY} PLAY 1")
        self.press(11, True)
        self.assertEqual((self.media(), self.keyboard()), ([self.PLAY_USAGE, 0], (1, [])))
        self.press(11, False)
        self.assertEqual(self.keyboard(), (0, []))

    def test_nothing_is_sent_while_output_is_off_or_the_key_was_already_down(self):
        self.one(f"SET_KEY 0 11 {self.PLAY} PLAY")
        self.press(11, True)
        self.assertEqual(self.media(), [], "output is off")
        self.one("SET_HID 1 FORCE")
        self.d.run(500)
        self.assertEqual(self.media(), [], "switching output on never presses a held key")
        self.press(11, False)
        self.assertEqual(self.media(), [])

    def test_the_other_control_codes_are_still_refused(self):
        for code in (15, 22):
            with self.subTest(code=code):
                self.assertEqual(self.one(f"SET_KEY 0 11 {code} X")["code"], "invalid_code")


class TestKnobActions(unittest.TestCase):
    """Outside the settings menu the knob is volume (turn) and mute (press); holding it opens the
    menu, where it adjusts settings and sends no media keys."""

    A, B, SW = 20, 21, 2   # firmware/include/pins.h
    VOLUME_UP, VOLUME_DOWN, MUTE = 0xE9, 0xEA, 0xE2
    LOOPS_PER_MS = 10      # vd_loop: one loop() per 100 us of fake time

    @classmethod
    def setUpClass(cls):
        cls.lib = dh.current_device()
        cls.reversed = "REVERSE_DIRECTION = true" in (TESTS_DIR.parent / "firmware" / "src" / "encoder.cpp").read_text()

    def setUp(self):
        self.lib.reset_flash()
        for k in range(16):
            self.lib.set_travel(k, 0.0)
        for pin in (self.A, self.B, self.SW):
            self.lib.pin_fake_set(pin, 1)
        self.d = dh.Device(self.lib)

    def ms(self, n: int) -> None:
        self.d.run(n * self.LOOPS_PER_MS)

    def turn(self, clockwise: bool) -> None:
        """One detent. The pin order that counts up depends on encoder.cpp REVERSE_DIRECTION."""
        up = [(0, 1), (0, 0), (1, 0), (1, 1)]
        down = [(1, 0), (0, 0), (0, 1), (1, 1)]
        for a, b in (up if clockwise != self.reversed else down):
            self.lib.pin_fake_set(self.A, a)
            self.lib.pin_fake_set(self.B, b)
            self.d.run(20)
        self.ms(20)

    def hold(self, ms: int) -> None:
        self.lib.pin_fake_set(self.SW, 0)
        self.ms(ms)
        self.lib.pin_fake_set(self.SW, 1)
        self.ms(50)

    def media(self) -> list:
        return [self.lib.usbfake_media_log_entry(i) for i in range(self.lib.usbfake_media_log_len())]

    def output_on(self) -> None:
        self.assertEqual(self.d.replies("SET_HID 1 FORCE")[0]["status"], "ok")

    def test_turning_sends_volume_up_and_down(self):
        self.output_on()
        wakes = self.lib.oled_stub_wakes()
        self.turn(clockwise=True)
        self.assertGreater(self.lib.oled_stub_wakes(), wakes, "a volume turn wakes a hidden display")
        self.turn(clockwise=False)
        self.assertEqual(self.media(), [self.VOLUME_UP, 0, self.VOLUME_DOWN, 0], "each click is one tap")
        self.assertEqual(self.lib.usbfake_media_held(), 0, "no media key left held")

    def test_a_short_press_mutes(self):
        self.output_on()
        self.hold(100)
        self.assertEqual(self.media(), [self.MUTE, 0])
        self.assertEqual(self.lib.oled_stub_menu_open(), 0)

    def test_nothing_is_sent_while_keyboard_output_is_off(self):
        self.turn(clockwise=True)
        self.hold(100)
        self.assertEqual(self.media(), [])

    def test_holding_opens_and_closes_the_settings_menu(self):
        self.output_on()
        before = self.d.config()["rt_sens"]
        self.hold(1100)
        self.assertEqual(self.lib.oled_stub_menu_open(), 1, "a one-second hold opens the menu")
        self.turn(clockwise=True)
        self.assertNotEqual(self.d.config()["rt_sens"], before, "in the menu, turning adjusts the setting")
        self.hold(1100)
        self.assertEqual(self.lib.oled_stub_menu_open(), 0, "holding again closes it")
        self.assertEqual(self.media(), [], "no volume or mute while opening, using or closing the menu")

    def test_volume_never_displaces_a_keystroke(self):
        self.output_on()
        self.lib.set_travel(3, 3.0)        # a key goes down while the knob turns
        for _ in range(3):
            self.turn(clockwise=True)
        host = (ctypes.c_uint8 * 7)()
        self.lib.usbfake_host_state(host)
        self.assertIn(38, list(host)[1:], "the held key (usage 38) stayed down on the host through the volume taps")
        self.lib.set_travel(3, 0.0)
        self.ms(50)
        counters = (ctypes.c_uint32 * 5)()
        self.lib.usbfake_counters(counters)
        self.assertEqual(counters[3], 0, "a report was refused: something sent while the endpoint was busy")
        self.assertEqual(self.media(), [self.VOLUME_UP, 0] * 3)

    # ---- knob modes (SET_KNOB): what the knob does on each layer
    NEXT, PREV, PLAY = 0xB5, 0xB6, 0xCD
    CTRL = 0x01

    def knob_mode(self, mode: int, layer: int = 0) -> None:
        r = self.d.replies(f"SET_KNOB {layer} {mode}")[0]
        self.assertEqual((r["status"], r["knob"]), ("ok", mode))

    def delivered(self) -> list:
        """Keyboard reports the host collected: (modifiers, usages held)"""
        out, buf = [], (ctypes.c_uint8 * 8)()
        for i in range(self.lib.usbfake_log_len()):
            self.lib.usbfake_log_entry(i, buf)
            if buf[0] == 2:
                out.append((buf[1], tuple(k for k in list(buf)[2:8] if k)))
        return out

    def mouse(self) -> list:
        return [self.lib.usbfake_mouse_log_entry(i) for i in range(self.lib.usbfake_mouse_log_len())]

    def test_media_mode_skips_tracks_and_plays(self):
        self.output_on()
        self.knob_mode(1)
        self.turn(clockwise=True)
        self.turn(clockwise=False)
        self.hold(100)
        self.assertEqual(self.media(), [self.NEXT, 0, self.PREV, 0, self.PLAY, 0])

    def test_scroll_mode_turns_the_mouse_wheel_and_presses_the_middle_button(self):
        self.output_on()
        self.knob_mode(2)
        self.turn(clockwise=True)
        self.turn(clockwise=True)
        self.turn(clockwise=False)
        self.assertEqual(self.lib.usbfake_mouse_wheel_total(), -1, "clockwise scrolls down, one step a click")
        self.hold(100)
        self.assertEqual(self.mouse(), [-1, -1, 1, 100 + 4, 100], "three wheel steps, then the middle button down and up")
        self.assertEqual(self.lib.usbfake_mouse_buttons(), 0, "no button left held")
        self.assertEqual(self.media(), [], "no volume")

    def test_zoom_arrow_and_undo_modes_type_their_combinations(self):
        self.output_on()
        cases = [(3, True, (self.CTRL, (0x2E,))), (3, False, (self.CTRL, (0x2D,))), (3, None, (self.CTRL, (0x27,))),
                 (4, True, (0, (0x4F,))), (4, False, (0, (0x50,))), (4, None, (0, (0x28,))),
                 (5, False, (self.CTRL, (0x1D,))), (5, True, (self.CTRL, (0x1C,)))]
        names = {3: "zoom", 4: "arrows", 5: "undo"}
        for mode, clockwise, combo in cases:
            with self.subTest(mode=names[mode], turn={True: "clockwise", False: "anticlockwise", None: "press"}[clockwise]):
                self.knob_mode(mode)
                self.lib.usbfake_clear_log()
                if clockwise is None:
                    self.hold(100)
                else:
                    self.turn(clockwise)
                self.ms(20)
                sent = self.delivered()
                self.assertIn(combo, sent)
                self.assertEqual(sent[-1], (0, ()), "everything is released afterwards")
        self.assertEqual(self.media(), [])

    def test_a_press_in_undo_mode_sends_nothing(self):
        self.output_on()
        self.knob_mode(5)
        self.lib.usbfake_clear_log()
        self.hold(100)
        self.assertEqual(self.delivered(), [])

    def test_a_combination_from_the_knob_leaves_a_held_key_down(self):
        self.output_on()
        self.knob_mode(5)
        self.lib.set_travel(3, 3.0)        # a key goes down, then the knob undoes
        self.ms(20)
        self.turn(clockwise=False)
        self.assertIn((self.CTRL, (38, 0x1D)), self.delivered(), "Ctrl+Z went out with the key still held")
        host = (ctypes.c_uint8 * 7)()
        self.lib.usbfake_host_state(host)
        self.assertEqual((host[0], [k for k in list(host)[1:] if k]), (0, [38]), "only the held key is left down")
        self.lib.set_travel(3, 0.0)
        self.ms(20)

    def test_each_layer_has_its_own_knob_mode(self):
        self.output_on()
        self.knob_mode(1, layer=1)
        self.turn(clockwise=True)                       # layer 0: still volume
        self.assertEqual(self.d.replies("SET_LAYER 1")[0]["status"], "ok")
        self.turn(clockwise=True)                       # layer 1: media
        self.assertEqual(self.media(), [self.VOLUME_UP, 0, self.NEXT, 0])
        self.assertEqual(self.d.config()["knob"], [0, 1, 0])

    def test_knob_modes_survive_a_save_and_nothing_is_sent_with_output_off(self):
        self.knob_mode(2, layer=2)
        self.d.replies("SAVE")
        self.d = dh.Device(self.lib)                    # power cycle: the saved settings load again
        self.assertEqual(self.d.config()["knob"], [0, 0, 2])
        self.assertEqual(self.d.replies("SET_LAYER 2")[0]["status"], "ok")
        self.turn(clockwise=True)
        self.hold(100)
        self.assertEqual((self.mouse(), self.media()), ([], []), "output is off after power-up")


if __name__ == "__main__":
    unittest.main(verbosity=2)
