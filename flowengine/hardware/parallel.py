"""Plan compatible procedure actions as one guarded controller path."""
from __future__ import annotations

import math
from dataclasses import dataclass

from flowengine.errors import StateError
from flowengine.schemas.device import PumpConfig


@dataclass(frozen=True)
class AxisAction:
    axis: str
    value: float
    relative: bool
    speed: float
    duration: float | None = None
    pump: PumpConfig | None = None
    direction: str | None = None


@dataclass
class ParallelPlan:
    axes: tuple[str, ...]
    moves: list[AxisAction]
    valves: dict[str, str]
    valve_rates: dict[str, float]
    acceleration: float | None


def _check_travel(cfg, target):
    if not math.isfinite(target):
        raise ValueError(f"{cfg.marlin_axis}: некорректная координата")
    if cfg.axis_calibration and not 0 < target < cfg.axis_calibration.travel:
        raise ValueError(f"{cfg.marlin_axis}: цель вне открытого калиброванного хода")


def plan_parallel(device, step, feedrate_cap):
    children = step.steps
    if len(children) < 2:
        raise ValueError("Выберите минимум два действия")
    valve_only = all(child.op == "set_valve" for child in children)
    if not valve_only and any(child.op == "set_valve" for child in children):
        raise ValueError("Переключение кранов и движение насосов требуют отдельных блоков")
    accelerations = {float(v) for v in [step.acceleration, *(c.acceleration for c in children)]
                     if v is not None}
    if len(accelerations) > 1:
        raise ValueError("Один совместный ход требует общего ускорения")
    acceleration = next(iter(accelerations), None)
    if acceleration is not None and not (math.isfinite(acceleration) and acceleration > 0):
        raise ValueError("Ускорение должно быть положительным")
    axes, moves, valves, rates = [], [], {}, {}
    for child in children:
        pump = None
        valve = None
        if child.op == "set_valve":
            valve = next((v for v in device.valves if v.name in {child.name, child.name + "_valve"}), None)
            if valve is None or not valve.calibrated or not device.shared_valve_endstop.channel:
                raise ValueError(f"{child.name}: требуется калибровка крана и общий концевик")
            axis = valve.axis
        elif child.op == "pump":
            pump = next((p for p in device.pumps if p.name == child.name and p.calibrated), None)
            if pump is None:
                raise ValueError(f"{child.name}: требуется калиброванный насос")
            axis = pump.axis
        elif child.op in {"move", "move_for"}:
            axis = child.axis
        else:
            raise ValueError(f"Недопустимое совместное действие {child.op}")
        cfg = next((a for a in device.axes if a.marlin_axis == axis), None)
        if cfg is None or len(axis) != 1 or axis == "E" or axis in axes:
            raise ValueError(f"{axis}: выберите отдельную известную буквенную ось для каждого действия")
        axes.append(axis)
        cap = min(cfg.feedrate_max, feedrate_cap)
        speed = min(cfg.feedrate_default, cap)
        duration = None
        if valve:
            slot = valve.position_slot(child.position)
            direction = valve.direction_toward_home or (-1 if cfg.home_direction == "min" else 1)
            if valve.position(slot) * direction >= 0:
                raise ValueError(f"{valve.name}: положение должно быть вне концевика")
            valves[valve.name] = slot
            speed = float(child.feedrate) if child.feedrate is not None else speed
            rates[valve.name] = speed
        else:
            if cfg.kind == "valve" or any(v.axis == axis for v in device.valves):
                raise ValueError(f"{axis}: используйте действие переключения крана")
            relative = True
            if pump:
                sign = pump.dispense_direction * (1 if child.direction == "dispense" else -1)
                value = sign * float(child.volume_ul) / pump.volume_per_unit_ul
                speed = float(child.flow_ul_min) / pump.volume_per_unit_ul
            else:
                if child.feedrate is not None:
                    factor = {"axis/min": 1, "axis/s": 60, "steps/s": 60 / cfg.steps_per_unit}
                    speed = float(child.feedrate) * factor[child.speed_units]
                if child.op == "move_for":
                    value = child.direction * speed * float(child.seconds) / 60
                    if abs(value) * cfg.steps_per_unit < 1 - 1e-9:
                        raise ValueError(f"{axis}: за заданное время получается меньше шага")
                else:
                    relative = child.by is not None
                    value = float(child.by if relative else child.to)
                    if child.units == "steps":
                        value /= cfg.steps_per_unit
                    if child.duration_s is not None:
                        duration = float(child.duration_s)
                        if relative and value:
                            speed = 60 * abs(value) / duration
            if not math.isfinite(value):
                raise ValueError(f"{axis}: некорректное перемещение")
            if not relative:
                _check_travel(cfg, value)
            elif cfg.axis_calibration and abs(value) >= cfg.axis_calibration.travel:
                raise ValueError(f"{axis}: перемещение превышает калиброванный ход")
            moves.append(AxisAction(axis, value, relative, speed, duration, pump,
                                    child.direction if pump else None))
        if not math.isfinite(speed) or not 0 < speed <= cap:
            raise ValueError(f"{axis}: скорость должна быть больше 0 и не выше {cap:g}")
    if len({device.axis(a).units for a in axes}) != 1:
        raise ValueError("Для совместного хода нужны одинаковые единицы осей")
    if not valve_only and any(len(set(axes).intersection(g.axes)) > 1 for g in device.endstop_inputs):
        raise ValueError("Оси используют общий вход концевиков")
    return ParallelPlan(tuple(axes), moves, valves, rates, acceleration)


async def run_parallel(sender, step):
    plan = plan_parallel(sender._map, step, sender._motion._feedrate_cap)
    if plan.valves:
        return await sender.valves.set_valves(plan.valves, feedrates=plan.valve_rates,
                                              acceleration=plan.acceleration)
    if sender.valves.lock.locked():
        raise StateError('Another motion operation is active')
    async with sender.valves.lock:
        starts = await sender.wait_idle()
        targets, speeds = {}, {}
        for move in plan.moves:
            axis = move.axis
            if move.pump:
                sender._check_pump_route(move.pump, move.direction)
            target = starts[axis] + move.value if move.relative else move.value
            _check_travel(sender._map.axis(axis), target)
            distance = abs(target - starts[axis])
            speed = 60 * distance / move.duration if distance and move.duration else move.speed
            checked = sender._motion.plan_absolute(axis, target, speed)
            if speed > checked.feedrate + 1e-9:
                raise ValueError(f"{axis}: заданная скорость выше предела")
            targets[axis], speeds[axis] = target, speed
        async with sender.acceleration(plan.acceleration, list(plan.axes)):
            result = await sender.move_independent(targets, speeds, settled_positions=starts)
        return {**result, "motion_complete": True}
