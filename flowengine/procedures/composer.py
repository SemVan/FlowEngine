"""Resolve parameters and expand nested procedure calls into executable steps."""

from __future__ import annotations

import hashlib
import json
import re
from bisect import bisect_right
from collections.abc import Callable
from dataclasses import dataclass
from operator import attrgetter
from typing import Any

from flowengine.errors import ProcedureError
from flowengine.schemas import CallStep, ParallelStep, Procedure, RepeatInlineStep, RepeatStep, Step
from flowengine.schemas.procedure import LoopCurve, LoopLaw, LoopRamp

ProcedureLoader = Callable[[str], Procedure]
_STEP_INDEX = re.compile(r"[1-9][0-9]{0,8}")
_STRUCTURAL_FIELDS = {"op", "title", "procedure", "times", "steps", "ramps", "overrides", "source_revision"}


@dataclass(frozen=True, slots=True)
class ExpandedProcedure:
    procedure: Procedure
    step_paths: list[str]


def matrix_source(procedure: Procedure) -> dict[str, Any]:
    source = procedure.model_dump(mode="json", include={"steps", "parameters"})
    encoded = json.dumps(source, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return {**source, "revision": hashlib.sha256(encoded.encode("utf-8")).hexdigest()}


def _interpolate(start: float, end: float, t: float, law: str) -> float:
    if law == "ease_in":
        t = t * t
    elif law == "ease_out":
        t = t * (2 - t)
    elif law in ("ease_in_out", "smooth"):
        t = t * t * (3 - 2 * t)
    if start == end or t == 0:
        return start
    if t == 1:
        return end
    if (start < 0) == (end < 0):
        return start + (end - start) * t
    return (1 - t) * start + t * end


def _rule_value(rule: LoopRamp | LoopLaw | LoopCurve, iteration: int, count: int) -> float:
    if isinstance(rule, LoopRamp):
        return rule.start + (iteration - 1) * rule.increment
    if isinstance(rule, LoopLaw):
        t = (iteration - 1) / (count - 1) if count > 1 else 0
        return _interpolate(rule.start, rule.end, t, rule.law)
    points = rule.points
    pos = bisect_right(points, iteration, key=attrgetter("repeat"))
    if pos == 0:
        return points[0].value
    left = points[pos - 1]
    if pos == len(points) or iteration == left.repeat or rule.interpolation == "step":
        return left.value
    right = points[pos]
    t = (iteration - left.repeat) / (right.repeat - left.repeat)
    return _interpolate(left.value, right.value, t, rule.interpolation)


def _iteration_body(
    loop: RepeatInlineStep | RepeatStep, body: list[Step], iteration: int
) -> list[Step]:
    updates: dict[int, dict[str, Any]] = {}
    exact = loop.overrides.get(str(iteration), {})
    if not loop.ramps and not exact:
        return body
    for path in sorted(loop.ramps.keys() | exact.keys()):
        index, _, field = path.partition(".")
        parts = field.split(".")
        if not _STEP_INDEX.fullmatch(index) or int(index) > len(body) or not all(parts):
            raise ProcedureError(f"invalid loop field {path!r}")
        offset = int(index) - 1
        if offset not in updates:
            updates[offset] = body[offset].model_dump()
        target = updates[offset]
        if parts[0] == "steps" and isinstance(body[offset], ParallelStep):
            if len(parts) < 3 or not _STEP_INDEX.fullmatch(parts[1]) or int(parts[1]) > len(target["steps"]):
                raise ProcedureError(f"invalid loop field {path!r}")
            target = target["steps"][int(parts[1]) - 1]
            parts = parts[2:]
        if parts[0] in _STRUCTURAL_FIELDS:
            raise ProcedureError(f"invalid loop field {path!r}")
        for key in parts[:-1]:
            if not isinstance(target.get(key), dict):
                raise ProcedureError(f"invalid loop field {path!r}")
            target = target[key]
        leaf = parts[-1]
        base = target.get(leaf)
        if type(base) not in (int, float, str, bool):
            raise ProcedureError(f"loop field {path!r} must be an existing scalar")
        if path in loop.ramps:
            ramp = loop.ramps[path]
            if type(base) not in (float, int):
                raise ProcedureError(f"ramp field {path!r} must be numeric")
            value = exact[path] if path in exact else _rule_value(ramp, iteration, loop.times)
        else:
            value = exact[path]
        if type(base) in (float, int):
            if type(value) not in (int, float):
                raise ProcedureError(f"loop field {path!r} requires a number")
            if type(base) is int and isinstance(value, float):
                if not value.is_integer():
                    raise ProcedureError(f"loop field {path!r} requires an integer")
                value = int(value)
        elif type(value) is not type(base):
            raise ProcedureError(f"loop field {path!r} requires {type(base).__name__}")
        target[leaf] = value
    variant = body.copy()
    for offset, data in updates.items():
        variant[offset] = type(body[offset]).model_validate(data)
    return variant


def expand_procedure(
    source: Procedure,
    loader: ProcedureLoader,
    parameters: dict[str, float | int | str | bool] | None = None,
    *,
    allow_draft: bool = False,
    max_depth: int = 8,
    max_steps: int = 10_000,
) -> ExpandedProcedure:
    """Resolve and flatten calls/repeats while retaining a readable source path."""
    steps: list[Step] = []
    paths: list[str] = []
    visits = 0

    def visit(
        current: Procedure,
        supplied: dict[str, float | int | str | bool] | None,
        stack: tuple[str, ...],
        prefix: tuple[str, ...],
        depth: int = 0,
        loop: RepeatStep | None = None,
        iteration: int = 1,
    ) -> None:
        nonlocal visits
        visits += 1
        if visits > max_steps + max_depth:
            raise ProcedureError(f"procedure expansion exceeds {max_steps + max_depth} calls")
        if current.name in stack:
            cycle = " → ".join((*stack, current.name))
            raise ProcedureError(f"recursive procedure call: {cycle}")
        if depth >= max_depth:
            chain = " → ".join((*stack, current.name))
            raise ProcedureError(f"procedure nesting exceeds {max_depth}: {chain}")

        resolved = current.resolve(supplied, allow_draft=allow_draft)
        next_stack = (*stack, current.name)
        body = resolved.steps
        if loop is not None:
            try:
                body = _iteration_body(loop, body, iteration)
            except (ValueError, ProcedureError) as exc:
                raise ProcedureError(f"{' → '.join(prefix)}: {exc}") from exc
        visit_steps(body, next_stack, prefix, current.name, depth + 1)

    def visit_steps(
        body: list[Step],
        stack: tuple[str, ...],
        prefix: tuple[str, ...],
        label: str,
        depth: int,
    ) -> None:
        if depth > max_depth:
            raise ProcedureError(f"procedure nesting exceeds {max_depth}")
        for index, step in enumerate(body, start=1):
            location = (*prefix, f"{label} step {index}")
            if isinstance(step, RepeatInlineStep):
                for iteration in range(1, step.times + 1):
                    loop_path = (*location, f"repeat {iteration}/{step.times}")
                    try:
                        variant = _iteration_body(step, step.steps, iteration)
                    except (ValueError, ProcedureError) as exc:
                        raise ProcedureError(f"{' → '.join(loop_path)}: {exc}") from exc
                    visit_steps(variant, stack, loop_path, step.title or "loop", depth + 1)
            elif isinstance(step, CallStep):
                visit(loader(step.procedure), step.parameters, stack, location, depth)
            elif isinstance(step, RepeatStep):
                child = loader(step.procedure)
                if (step.overrides or step.ramps) and matrix_source(child)["revision"] != step.source_revision:
                    raise ProcedureError(
                        f"Исходная процедура {step.procedure!r} изменилась. Проверьте настройки повтора."
                    )
                for iteration in range(1, step.times + 1):
                    visit(
                        child, step.parameters, stack,
                        (*location, f"repeat {iteration}/{step.times}"), depth, step, iteration,
                    )
            else:
                steps.append(step)
                paths.append(" → ".join(location))
                if len(steps) > max_steps:
                    raise ProcedureError(f"expanded procedure exceeds {max_steps} steps")

    visit(source, parameters, (), ())
    flattened = Procedure(
        name=source.name,
        title=source.title,
        description=source.description,
        version=source.version,
        draft=False,
        parameters={},
        steps=steps,
    )
    return ExpandedProcedure(flattened, paths)
