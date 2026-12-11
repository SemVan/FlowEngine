import pytest

from flowengine.errors import ControllerError
from tests.test_independent_pumps import StreamingPumps, bench


class TargetReportingPumps(StreamingPumps):
    def __init__(self):
        super().__init__()
        self.polls = 0
        self.trigger_after = None

    async def _handle(self, command):
        if self.streaming and command == "M119" and self.pending:
            self.polls += 1
            self.trigger = self.trigger_after is not None and self.polls >= self.trigger_after
        if self.streaming and command.startswith("M114"):
            actual = dict(self._positions)
            counts = dict(self._counts)
            for segment in self.pending:
                self._positions.update(segment["targets"])
                for axis, target in segment["targets"].items():
                    self._counts[axis] = self.counter_start[axis] + round(
                        (target - self.counter_positions[axis]) * self._steps_per_unit[axis])
            try:
                return await super()._handle(command)
            finally:
                self._positions = actual
                self._counts = counts
        result = await super()._handle(command)
        if self.streaming and command == "M119":
            for axis, position in self.counter_positions.items():
                self._counts[axis] = self.counter_start[axis] + round(
                    (self._positions[axis] - position) * self._steps_per_unit[axis])
        return result


async def streaming_bench():
    sender, old, _ = await bench()
    transport = TargetReportingPumps()
    transport._positions = dict(old._positions)
    transport._counts = dict(old._counts)
    transport.physical = dict(old.physical)
    transport.counter_start = dict(transport._counts)
    transport.counter_positions = dict(transport._positions)
    await old.close()
    await transport.open()
    transport.streaming = True
    transport.name = "marlin"
    sender._q._transport = transport
    sender._timeouts = sender._timeouts.model_copy(update={"move": 1.0})
    return sender, transport


async def move(sender, kind):
    if kind == "relative":
        await sender.jog("X", 4, 120)
    elif kind == "absolute":
        await sender.move_to("X", sender._motion.positions["X"] + 4, 120)
    elif kind == "time":
        await sender.move_for("X", 1, 120, 2)
    elif kind == "common":
        await sender.move_multi({"X": 4, "Y": -4}, feedrate=120, relative=True)
    elif kind == "duration":
        await sender.move_multi({"X": 4}, duration_s=2, relative=True)
    else:
        await sender.move_multi({"X": 4, "Y": -4}, axis_feedrates={"X": 120, "Y": 60}, relative=True)
    await sender.wait_idle()


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["relative", "absolute", "time", "common", "duration", "independent"])
async def test_mid_move_switch_stops_without_blocking_wait(kind):
    sender, transport = await streaming_bench()
    transport.trigger_after = 3
    try:
        with pytest.raises(ControllerError, match="концевик"):
            await move(sender, kind)
        assert transport.polls == 3
        assert not transport.pending
        assert "M410" in transport.commands
        last_move = max(i for i, command in enumerate(transport.commands) if command.startswith("G1 "))
        stop = transport.commands.index("M410")
        assert last_move < stop
        assert not any(c.startswith("G1 ") for c in transport.commands[stop + 1:])
        assert "M400" not in transport.commands[last_move:stop]
        assert not any(sender._motion.homed.values())
        assert not any(transport.driver_enabled[a] for a in "XY")
    finally:
        await transport.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["relative", "common", "independent"])
async def test_projected_position_and_counts_do_not_end_parallel_monitoring(kind):
    sender, transport = await streaming_bench()
    try:
        await move(sender, kind)
        assert transport.polls >= 10
        assert not transport.pending
        assert all(sender._motion.homed.values())
        assert transport.commands.count("M410") == 1
        assert "M400" in transport.commands
        assert len([c for c in transport.commands if c.startswith("G1 ")]) == (2 if kind == "independent" else 1)
    finally:
        await transport.close()
