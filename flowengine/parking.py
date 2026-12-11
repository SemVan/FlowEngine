"""рабочая сессия начинается из сохранённой парковки, полный промер сюда не входит"""
from __future__ import annotations

import asyncio
import logging

from flowengine.errors import StateError
from flowengine.parking_store import read_receipt, receipt_path, save_receipt
from flowengine.state import State

log = logging.getLogger(__name__)


def parking_status(ctx):
    receipt = read_receipt(ctx)
    return {"configured": bool(ctx.device_map.parking.positions),
            "positions": ctx.device_map.parking.positions,
            "feedrates": ctx.device_map.parking.feedrates,
            "home_on_start": ctx.device_map.parking.home_on_start,
            "saved_parking": receipt,
            "reference_source": getattr(ctx.sender, "reference_source", "unknown"),
            "note": "Старт из парковки предполагает, что выключенные узлы не сдвигали. Это расчётная привязка, без поиска концевиков."}


async def restore_parking(ctx):
    targets = ctx.device_map.parking.positions
    receipt = read_receipt(ctx)
    if ctx.transport.name != "mock" and not ctx.runtime.motion.enabled:
        return {"restored": False, "reason": "В профиле выключено управление установкой"}
    if not targets or not receipt:
        return {"restored": False, "reason": "Нет завершённой парковки для текущего профиля"}
    ctx.state.require(State.CONNECTED_IDLE)
    if ctx.runner.status["running"] or ctx.queue.depth or ctx.sender.valves.lock.locked() or ctx.sender.manual_session:
        raise StateError("Сначала завершите текущую операцию")
    if all(ctx.motion.homed.get(a) for a in targets):
        return {"restored": False, "reason": "Привязка уже установлена"}
    if receipt.get("positions") != targets:
        return {"restored": False, "reason": "Парковочные координаты изменились"}
    await ctx.state.transition(State.HOMING, detail="Восстанавливаем координаты из парковки · без движения")
    epoch = ctx.sender.reference_epoch
    try:
        channels = {ctx.device_map.axis(a).axis_calibration.channel for a in targets
                    if ctx.device_map.axis(a).axis_calibration is not None}
        if ctx.device_map.valves:
            channels.add(ctx.device_map.shared_valve_endstop.channel)
        if channels:
            switches = await ctx.sender.read_endstops()
            if ctx.sender.reference_epoch != epoch:
                raise StateError("Восстановление парковки прервано")
            if any(switches.get(channel) is not False for channel in channels):
                receipt_path(ctx.transport.name).unlink(missing_ok=True)
                reason = "Парковка не подтверждена: концевик нажат или вход недоступен. Требуется HOME."
                await ctx.state.transition(State.CONNECTED_IDLE, detail=reason)
                return {"restored": False, "reason": reason}
        # G92 задаёт координаты без движения
        receipt_path(ctx.transport.name).unlink(missing_ok=True)
        await ctx.sender.hold_references()
        await ctx.queue.send("G92 " + " ".join(f"{a}{v:.6f}" for a, v in targets.items()), timeout=ctx.runtime.timeouts.diagnostics)
        await ctx.sender.wait_idle()
        if ctx.sender.reference_epoch != epoch or ctx.state.state != State.HOMING:
            raise StateError("Восстановление парковки прервано")
        for axis, position in targets.items():
            ctx.motion.mark_referenced(axis, position)
        for valve in ctx.device_map.valves:
            st = ctx.sender.valves.states[valve.name]
            st.state, st.current, st.error = "REFERENCED", "PARK", None
        ctx.sender.reference_source = "saved_parking"
        await ctx.state.transition(State.CONNECTED_IDLE, detail="Готов из парковки · без HOME")
        return {"restored": True, "positions": targets, "reference_source": "saved_parking"}
    except BaseException:
        await ctx.sender.abort()
        if ctx.state.state == State.HOMING:
            await ctx.state.transition(State.ERRORED, detail="Не удалось восстановить парковку")
        raise


async def prepare_unparked(ctx):
    parking = ctx.device_map.parking
    axes = [axis for axis in ("X", "Y") if axis in parking.positions]
    valves = ctx.device_map.valves
    channels = {axis: ctx.device_map.axis(axis).axis_calibration.channel for axis in axes}
    if valves:
        channels["краны"] = ctx.device_map.shared_valve_endstop.channel

    def speed(axis):
        configured = parking.feedrates.get(axis, ctx.device_map.axis(axis).feedrate_default)
        return min(ctx.motion.max_feedrate(axis), configured)

    epoch = ctx.sender.reference_epoch

    async def progress(detail):
        if ctx.state.state == State.HOMING and epoch == ctx.sender.reference_epoch:
            await ctx.state.transition(State.HOMING, detail=detail)

    try:
        switches = await ctx.sender.read_endstops()
        blocked = [f"{name} ({channel})" for name, channel in channels.items()
                   if switches.get(channel) is not False]
        if ctx.state.state != State.HOMING or epoch != ctx.sender.reference_epoch:
            return
        if blocked:
            detail = "Автоподготовка остановлена: нажат или недоступен концевик " + ", ".join(blocked)
            await ctx.state.transition(State.CONNECTED_IDLE, detail=detail)
            return

        for valve in valves:
            await progress(f"Автоподготовка: HOME и стартовая позиция крана {valve.axis}")
            async with asyncio.timeout(2 * ctx.runtime.timeouts.homing):
                await ctx.sender.home([valve.axis], progress=progress)
            if epoch != ctx.sender.reference_epoch or ctx.state.state != State.HOMING:
                return
            await progress(f"Автоподготовка: кран {valve.axis} идёт в стартовую позицию")
            target = parking.positions[valve.axis]
            slot = next((name for name in ("A", "B") if abs(target - valve.position(name)) <= 1e-6), None)
            if slot:
                await ctx.sender.set_valve(valve.name, slot, speed(valve.axis))
            else:
                await ctx.sender.valves.park(valve.name, target, speed(valve.axis))
            if epoch != ctx.sender.reference_epoch or ctx.state.state != State.HOMING:
                return

        if axes:
            await ctx.sender.home(axes, progress=progress)
            if ctx.state.state != State.HOMING or epoch != ctx.sender.reference_epoch:
                return
            await ctx.state.transition(State.MOVING, detail="Автоподготовка: шприцы идут в стартовые позиции")
            targets = {axis: parking.positions[axis] for axis in axes}
            await ctx.sender.move_independent(targets, {axis: speed(axis) for axis in axes})
        if ctx.state.state in {State.HOMING, State.MOVING} and epoch == ctx.sender.reference_epoch:
            ctx.sender.reference_source = "startup_home"
            await ctx.state.transition(State.CONNECTED_IDLE, detail="Узлы в стартовых позициях")
    except Exception as exc:
        if epoch == ctx.sender.reference_epoch:
            await ctx.sender.abort(release_all=True)
        if ctx.state.state in {State.HOMING, State.MOVING, State.CONNECTED_IDLE}:
            cause = str(exc) or "истекло время поиска концевика"
            await ctx.state.transition(State.ERRORED, detail=f"Автоподготовка не завершена: {cause}")
        log.exception("Startup homing failed")


async def park_and_finish(ctx, *, after_procedure=False):
    ctx.state.require(State.CONNECTED_IDLE)
    owns_run = after_procedure and ctx.runner.owns_current_task()
    if ((ctx.runner.status["running"] and not owns_run) or ctx.queue.depth
            or ctx.sender.valves.lock.locked() or ctx.sender.manual_session):
        raise StateError("Сначала завершите текущую операцию")
    targets = ctx.device_map.parking.positions
    if not targets:
        raise ValueError("Задайте device_map.parking.positions в конфиге или запомните текущие положения")
    if ctx.transport.name != "mock" and not ctx.runtime.motion.enabled:
        raise StateError("Движение выключено в активном профиле")
    missing = [a for a in targets if not ctx.motion.homed.get(a)]
    if missing:
        raise StateError("Нет привязки для парковки: " + ", ".join(missing))
    rates = {a: ctx.device_map.parking.feedrates.get(a, ctx.device_map.axis(a).feedrate_default) for a in targets}
    # проверяем весь план до первого движения
    for axis, target in targets.items():
        ctx.motion.plan_absolute(axis, target, rates[axis])
    if any(not v.calibrated for v in ctx.device_map.valves):
        raise StateError("Сначала сохраните рабочие положения всех кранов")
    epoch = ctx.sender.reference_epoch
    await ctx.state.transition(State.MOVING, detail="Парковка перед завершением сессии")
    receipt_path(ctx.transport.name).unlink(missing_ok=True)
    try:
        for valve in ctx.device_map.valves:
            await ctx.sender.valves.park(valve.name, targets[valve.axis], rates[valve.axis])
            if epoch != ctx.sender.reference_epoch:
                raise StateError("Парковка прервана")
        pumps = {a: v for a, v in targets.items() if not ctx.sender.valves.for_axis(a)}
        if pumps:
            await ctx.sender.move_independent(pumps, {a: rates[a] for a in pumps})
        positions = await ctx.sender.wait_idle()
        if epoch != ctx.sender.reference_epoch or any(abs(positions[a] - v) > .02 for a, v in targets.items()):
            raise StateError("Парковочные координаты не достигнуты")
        await ctx.sender.motors(False)
        if epoch != ctx.sender.reference_epoch or ctx.state.state != State.MOVING:
            raise StateError("Парковка прервана")
        # отметка появляется только после завершения всего хода и подтверждённого M18
        receipt = save_receipt(ctx, dict(targets))
        ctx.sender.reference_source = "parked"
        await ctx.state.transition(State.CONNECTED_IDLE, detail="Узлы припаркованы · моторы отпущены")
        return {"parked": True, "released": True, "receipt": receipt}
    except BaseException:
        receipt_path(ctx.transport.name).unlink(missing_ok=True)
        await ctx.sender.abort()
        if ctx.state.state == State.MOVING:
            await ctx.state.transition(State.ERRORED, detail="Парковка не завершена; отметка не сохранена")
        raise
