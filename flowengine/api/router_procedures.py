"""Procedures endpoints — Phase 2.

Phase 1 ships only `GET /api/procedures` (list of available procedures, loaded
from YAML and lint-checked). Execution endpoints return 501 until Phase 2.
"""

from __future__ import annotations

import logging
from collections import Counter
from typing import Annotated

from fastapi import APIRouter, Body, Depends, HTTPException

from flowengine.api.deps import AppContext, get_ctx
from flowengine.api.router_motion import stop
from flowengine.config_store import display_file, save_yaml
from flowengine.errors import ConfigError, FlowEngineError
from flowengine.loaders import list_procedures, load_procedure
from flowengine.procedures import expand_procedure
from flowengine.procedures.composer import matrix_source
from flowengine.procedures.preflight import execution_issues, reference_issues, session_warnings
from flowengine.schemas import CallStep, Procedure, RepeatInlineStep, RepeatStep
from flowengine.schemas.procedure import RequireReferenceStep

log = logging.getLogger(__name__)
router = APIRouter(prefix="/api/procedures", tags=["procedures"])
Context = Annotated[AppContext, Depends(get_ctx)]
RunParameters = Annotated[dict[str, float | int | str | bool] | None, Body()]


def _find(name: str):
    matches = [path for path in list_procedures() if name in {path.stem, path.name}]
    if len(matches) > 1:
        raise HTTPException(409, f"Несколько YAML процедуры {name!r}. Оставьте одно имя файла.")
    if matches:
        return matches[0]
    raise HTTPException(status_code=404, detail=f"procedure {name!r} not found")


def _load_named(name: str) -> Procedure:
    return load_procedure(_find(name))


async def _prepare_execution(ctx: AppContext, steps, *, park_after=False):
    # A read-only measurement must not restore parking / touch motor settings.
    if not park_after and all(s.op in {"read_sensors", "dwell", "log", "checkpoint", "require_reference"} for s in steps):
        return
    if ctx.transport.name != "mock" and not ctx.runtime.motion.enabled:
        raise ValueError("motion interlock is disabled")
    from flowengine.parking import restore_parking
    await restore_parking(ctx)


def _parking_issues(procedure, device, homed):
    targets = device.parking.positions
    if not targets:
        return ["Задайте парковочные координаты в разделе «Рабочая сессия»."]
    valves = [v.axis for v in device.valves if not v.calibrated]
    if valves:
        return ["Для парковки сохраните рабочие положения кранов " + ", ".join(valves)]
    probe = procedure.model_copy(update={
        "steps": [*procedure.steps, RequireReferenceStep(op="require_reference", axes=list(targets))]
    })
    return [
        issue.replace(f"Шаг {len(probe.steps)}:", "Парковка:", 1)
        for issue in reference_issues(probe, device, homed)
        if issue.startswith(f"Шаг {len(probe.steps)}:")
    ]


@router.get("")
async def list_all():
    out = []
    paths = list_procedures()
    counts = Counter(path.stem for path in paths)
    for path in paths:
        file = display_file("procedures", path)
        if counts[path.stem] > 1:
            out.append({"file": file, "ok": False, "error": "Повторяющееся имя файла"})
            continue
        try:
            proc = load_procedure(path)
        except ConfigError as e:
            out.append({"file": file, "ok": False, "error": str(e)})
            continue
        out.append(
            {
                "file": file,
                "name": proc.name,
                "title": proc.title,
                "description": proc.description,
                "steps": len(proc.steps),
                "draft": proc.draft,
                "parameters": list(proc.parameters),
                "parameter_definitions": {k: v.model_dump() for k, v in proc.parameters.items()},
                "composite": any(isinstance(s, (CallStep, RepeatStep, RepeatInlineStep)) for s in proc.steps),
                "ok": True,
            }
        )
    return out


@router.get("/status")
async def status(ctx: Context):
    return ctx.runner.status


@router.get("/{name}")
async def get_one(name: str):
    try:
        return load_procedure(_find(name)).model_dump()
    except ConfigError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.get("/{name}/matrix-source")
async def get_matrix_source(name: str):
    try:
        return matrix_source(_load_named(name))
    except ConfigError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.put("/{name}")
async def save(name: str, procedure: Procedure):
    if procedure.name != name:
        raise HTTPException(status_code=400, detail="URL name must match procedure.name")
    try:
        path = save_yaml("procedures", name, procedure)
    except ConfigError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"ok": True, "name": name, "file": path.name}


@router.post("/{name}/preview")
async def preview(
    name: str,
    ctx: Context,
    parameters: RunParameters = None,
    park_after: bool = False,
):
    """Resolve a saved procedure without sending anything to the controller."""
    try:
        source = _load_named(name)
        expanded = expand_procedure(
            source,
            _load_named,
            parameters,
            allow_draft=True,
        )
    except (FlowEngineError, ValueError) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    from flowengine.parking_store import read_receipt
    ready = ctx.motion.homed
    if read_receipt(ctx):
        ready.update(dict.fromkeys(ctx.device_map.parking.positions, True))
    readiness = reference_issues(expanded.procedure, ctx.device_map, ready)
    if park_after:
        readiness += _parking_issues(expanded.procedure, ctx.device_map, ready)
    return {
        "name": name,
        "draft": source.draft,
        "steps": [
            step.model_dump(mode="json", exclude_none=True) for step in expanded.procedure.steps
        ],
        "step_paths": expanded.step_paths,
        "execution_issues": execution_issues(expanded.procedure, ctx.device_map, ctx.runtime),
        "readiness_issues": readiness,
        "park_after": park_after,
        "session_warnings": session_warnings(expanded.procedure),
        "warning": "Static preview sends no commands; positions, firmware settings and wiring still require verification.",
    }


@router.post("/{name}/steps/{step_number}/run")
async def run_step(
    name: str,
    step_number: int,
    ctx: Context,
    parameters: RunParameters = None,
):
    """Execute one selected step, including from a draft procedure."""
    try:
        source = _load_named(name)
        resolved = source.resolve(parameters, allow_draft=True)
        if step_number < 1 or step_number > len(resolved.steps):
            raise ValueError(f"step number must be between 1 and {len(resolved.steps)}")
        step = resolved.steps[step_number - 1]
        if isinstance(step, (CallStep, RepeatStep, RepeatInlineStep)):
            selected = Procedure(name=f"{name}_selected", steps=[step])
            expanded = expand_procedure(selected, _load_named, allow_draft=True)
            paths = [
                path.replace(f"{name}_selected step 1", f"{name} step {step_number}", 1)
                for path in expanded.step_paths
            ]
            issues = execution_issues(expanded.procedure, ctx.device_map, ctx.runtime)
            if issues:
                raise ValueError("; ".join(issues))
            await _prepare_execution(ctx, expanded.procedure.steps)
            await ctx.runner.run_selected(
                name,
                step_number,
                expanded.procedure.steps,
                paths,
            )
        else:
            issues = execution_issues(
                Procedure(name=name, steps=[step]), ctx.device_map, ctx.runtime
            )
            if issues:
                raise ValueError("; ".join(issues))
            await _prepare_execution(ctx, [step])
            await ctx.runner.run_one(name, step_number, step)
    except (FlowEngineError, ValueError) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return {
        "ok": True,
        "single_step": True,
        "operation": step.op,
        **ctx.runner.status,
    }


@router.post("/{name}/run")
async def run(
    name: str,
    ctx: Context,
    parameters: RunParameters = None,
    park_after: bool = False,
):
    try:
        source = _load_named(name)
        expanded = expand_procedure(source, _load_named, parameters)
        issues = execution_issues(expanded.procedure, ctx.device_map, ctx.runtime)
        if not issues:
            await _prepare_execution(ctx, expanded.procedure.steps, park_after=park_after)
        issues += reference_issues(expanded.procedure, ctx.device_map, ctx.motion.homed)
        if park_after:
            issues += _parking_issues(expanded.procedure, ctx.device_map, ctx.motion.homed)
        if issues:
            raise ValueError("; ".join(issues))
        from functools import partial
        from flowengine.parking import park_and_finish
        callback = partial(park_and_finish, ctx, after_procedure=True) if park_after else None
        ctx.runner.start(expanded.procedure, expanded.step_paths, park_after=callback)
    except (FlowEngineError, ValueError) as e:
        raise HTTPException(status_code=409, detail=str(e)) from e
    return {"ok": True, **ctx.runner.status}


@router.post("/abort")
async def abort(ctx: Context):
    return {**await stop(ctx), **ctx.runner.status}
