import pytest

from flowengine.errors import ControllerError
from flowengine.hardware.motion_timing import motion_budget


SETTINGS = ["M203 X20 Y20", "M201 X100 Y100", "M204 P3000 T3000"]


def test_budget_accounts_for_real_axis_speed_cap_and_override():
    path = [{"targets": {"X": 20}, "feedrate": 2400}]
    assert motion_budget(path, {"X": 0}, SETTINGS, ["FR:100%"]) == pytest.approx(1.45)
    assert motion_budget(path, {"X": 0}, SETTINGS, ["FR:25%"]) == pytest.approx(2.35)


def test_short_move_uses_acceleration_and_braking_instead_of_full_speed():
    path = [{"targets": {"X": 1}, "feedrate": 1200}]
    assert motion_budget(path, {"X": 0}, SETTINGS, ["FR:100%"]) == pytest.approx(.45)


def test_missing_controller_limits_block_motion_budget():
    with pytest.raises(ControllerError):
        motion_budget([{"targets": {"X": 20}, "feedrate": 120}], {"X": 0}, [], ["FR:100%"])
