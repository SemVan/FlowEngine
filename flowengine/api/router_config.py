"""Read active config and persist validated profiles and rack definitions."""

from __future__ import annotations

from collections import Counter
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException

from flowengine.api.deps import AppContext, get_ctx
from flowengine.config import REPO_CONFIG_DIR
from flowengine.config_store import display_file, find_saved, list_saved, load_yaml, save_yaml, saved_path, validate_name
from flowengine.errors import ConfigError
from flowengine.schemas import ConfigurationProfile, RackConfig
from flowengine.loaders import load_device_map, load_runtime, load_modes

router = APIRouter(prefix="/api", tags=["config"])
Context = Annotated[AppContext, Depends(get_ctx)]


@router.get("/config")
async def get_config(ctx: Context):
    return {
        "device_map": ctx.device_map.model_dump(),
        "runtime": ctx.runtime.model_dump(),
        "modes": ctx.modes.model_dump() if ctx.modes else None,
    }


@router.get("/schemas")
async def get_schemas():
    """JSON schemas for clients that want to render forms generically."""
    from flowengine.schemas import DeviceMap, ModesConfig, Procedure, RuntimeParams

    return {
        "DeviceMap": DeviceMap.model_json_schema(),
        "RuntimeParams": RuntimeParams.model_json_schema(),
        "ModesConfig": ModesConfig.model_json_schema(),
        "ConfigurationProfile": ConfigurationProfile.model_json_schema(),
        "RackConfig": RackConfig.model_json_schema(),
        "Procedure": Procedure.model_json_schema(),
    }


@router.get("/config/default-profile")
async def default_profile():
    return ConfigurationProfile(name="default", device_map=load_device_map(),
                                runtime=load_runtime(), modes=load_modes()).model_dump()


@router.get("/config/profiles")
def profiles():
    return _summaries("profiles", list_saved("profiles"), ConfigurationProfile)


@router.get("/config/profiles/{name}")
def get_profile(name: str):
    try:
        return load_yaml(find_saved("profiles", name), ConfigurationProfile).model_dump()
    except ConfigError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.put("/config/profiles/{name}")
def put_profile(name: str, profile: ConfigurationProfile):
    if name == "default":
        raise HTTPException(400, "default is reserved; choose a personal profile name")
    if profile.name != name:
        raise HTTPException(status_code=400, detail="URL name must match profile.name")
    try:
        # An editor opened before a calibration/procedure result was saved must
        # not erase the newer evidence when saving hardware settings.
        try:
            previous = load_yaml(find_saved("profiles", name), ConfigurationProfile)
        except ConfigError:
            previous = None
        if previous:
            import json
            records = {json.dumps(r.model_dump(mode="json"), sort_keys=True): r
                       for r in [*previous.commissioning, *profile.commissioning]}
            profile = profile.model_copy(update={"commissioning": sorted(
                records.values(), key=lambda r: r.timestamp.isoformat())})
        path = save_yaml("profiles", name, profile)
    except ConfigError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {
        "ok": True,
        "name": name,
        "file": path.name,
        "restart_required": True,
        "live_apply_url": f"/api/commissioning/profiles/{name}/apply",
        "restart_command": f"python -m flowengine --profile {name}",
        "file_path": str(path),
    }


@router.get("/config/racks")
async def racks():
    paths = list_saved("racks")
    seen = {path.name for path in paths}
    paths.extend(
        path for path in sorted((REPO_CONFIG_DIR / "racks").glob("*.yaml")) if path.name not in seen
    )
    return _summaries("racks", paths, RackConfig)


@router.get("/config/racks/{name}")
async def get_rack(name: str):
    try:
        name = validate_name(name)
        path = saved_path("racks", name) or REPO_CONFIG_DIR / "racks" / f"{name}.yaml"
        return load_yaml(path, RackConfig).model_dump()
    except ConfigError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.put("/config/racks/{name}")
async def put_rack(name: str, rack: RackConfig):
    if rack.name != name:
        raise HTTPException(status_code=400, detail="URL name must match rack.name")
    try:
        path = save_yaml("racks", name, rack)
    except ConfigError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"ok": True, "name": name, "file": path.name}


@router.post("/config/racks/{name}/plan")
async def plan_rack(name: str, cells: list[str]):
    rack = await get_rack(name)
    model = RackConfig.model_validate(rack)
    try:
        return {
            "rack": name,
            "axes": {"x": model.x_axis, "y": model.y_axis, "z": model.z_axis},
            "positions": [model.coordinates(cell) for cell in cells],
            "executable": bool(
                model.x_axis and model.y_axis and model.z_axis and model.safe_z is not None
            ),
        }
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


def _summaries(kind, paths, model):
    counts = Counter(path.stem for path in paths)
    return [_summary(kind, path, model, counts[path.stem] > 1) for path in paths]


def _summary(kind, path, model, duplicate):
    file = display_file(kind, path)
    if duplicate:
        return {"name": path.stem, "file": file, "ok": False, "error": "Повторяющееся имя файла"}
    try:
        item = load_yaml(path, model)
        return {"name": item.name, "file": file, "description": item.description, "ok": True}
    except ConfigError as exc:
        return {"name": path.stem, "file": file, "ok": False, "error": str(exc)}
