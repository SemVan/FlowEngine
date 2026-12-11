import pytest

from flowengine.hardware.parallel import plan_parallel, run_parallel
from flowengine.schemas.procedure import ParallelStep
from flowengine.schemas.device import PumpConfig
from tests.test_independent_pumps import bench
from tests.test_syringe_group_home import pair_map
from tests.test_valves import stack


def block(*steps, **kwargs):
    return ParallelStep(op="parallel", steps=list(steps), **kwargs)


async def test_joint_absolute_steps_and_timed_relative_move():
    sender, transport, _ = await bench()
    start = len(transport.commands)
    x = sender._motion.positions["X"]
    y = sender._motion.positions["Y"]
    result = await run_parallel(sender, block(
        dict(op="move", axis="X", to=(x + 2) * 80, units="steps", duration_s=1),
        dict(op="move_for", axis="Y", direction=-1, seconds=3, feedrate=80, speed_units="steps/s"),
    ))
    lines = [line for line in transport.commands[start:] if line.startswith("G1 ")]
    assert len(lines) == 2 and "X" in lines[0] and "Y" in lines[0] and "X" not in lines[1]
    assert result["axes"]["X"]["position"] == pytest.approx(x + 2)
    assert result["axes"]["Y"]["position"] == pytest.approx(y - 3)
    assert result["nominal_duration_s"] == pytest.approx(3)


async def test_invalid_last_target_prevents_first_move():
    sender, transport, _ = await bench()
    start = len(transport.commands)
    with pytest.raises(ValueError):
        await run_parallel(sender, block(
            dict(op="move", axis="X", by=1), dict(op="move", axis="Y", by=9)))
    assert not any(line.startswith("G1 ") for line in transport.commands[start:])


async def test_calibrated_dose_with_move_checks_route_then_converts_volume():
    sender, transport, _ = await bench()
    pump = PumpConfig(name="dose", kind="syringe", axis="X", volume_per_unit_ul=5, calibrated=True)
    plan = block(dict(op="pump", name="dose", volume_ul=10, flow_ul_min=300),
                 dict(op="move", axis="Y", by=-1, feedrate=120))
    sender._map = sender._map.model_copy(update={"pumps": [pump.model_copy(update={
        "allowed_routes": {"dispense": {"wash": ["A"]}}})]})
    start = len(transport.commands)
    with pytest.raises(ValueError, match="route|valve"):
        await run_parallel(sender, plan)
    assert not any(line.startswith("G1 ") for line in transport.commands[start:])
    sender._map = sender._map.model_copy(update={"pumps": [pump]})
    result = await run_parallel(sender, plan)
    assert result["axes"]["X"]["nominal_duration_s"] == pytest.approx(2)


async def test_valves_have_individual_rates_and_restore_shared_settings():
    sender, transport = await stack()
    await sender.valves.home_all()
    result = await run_parallel(sender, block(
        dict(op="set_valve", name="wash", position="B", feedrate=120),
        dict(op="set_valve", name="sample", position="B", feedrate=60)))
    assert [set(s["targets"]) for s in result["segments"]] == [{"A", "C"}, {"C"}]
    assert result["positions"] == {"wash_valve": "B", "sample_valve": "B"}
    assert transport.soft_endstops


@pytest.mark.parametrize("second", [
    dict(op="move_for", axis="X", feedrate=10, seconds=1),
    dict(op="set_valve", name="sample", position="A"),
    dict(op="move", axis="Y", by=1, acceleration=3),
])
def test_preflight_refuses_incompatible_actions(second):
    with pytest.raises(ValueError):
        plan_parallel(pair_map(), block(dict(op="move", axis="X", by=1, acceleration=2), second), 1200)

def test_preflight_validates_shared_inputs_units_and_component_speed():
    from flowengine.schemas.device import EndstopInput

    device = pair_map()
    move = block(dict(op="move", axis="X", by=1), dict(op="move", axis="Y", by=-1))
    shared = device.model_copy(update={"endstop_inputs": [EndstopInput(channel="shared", axes=["X", "Y"])]})
    with pytest.raises(ValueError, match="общий вход"):
        plan_parallel(shared, move, 600)
    mixed = device.model_copy(update={"axes": [device.axes[0], device.axes[1].model_copy(update={"units": "deg"})]})
    with pytest.raises(ValueError, match="единицы"):
        plan_parallel(mixed, move, 600)
    timed = block(dict(op="move", axis="X", by=4, duration_s=.2), move.steps[1])
    with pytest.raises(ValueError, match="скорость"):
        plan_parallel(device, timed, 600)


async def test_active_valve_operation_blocks_parallel_axes_before_commands():
    from flowengine.errors import StateError

    sender, transport, _ = await bench()
    start = len(transport.commands)
    async with sender.valves.lock:
        with pytest.raises(StateError):
            await run_parallel(sender, block(dict(op="move", axis="X", by=1), dict(op="move", axis="Y", by=-1)))
    assert not transport.commands[start:]
