"""текстовый редактор проверенных YAML и журнал очереди, без прямого доступа к путям"""
from __future__ import annotations

import hashlib
import json
import os
import tempfile
from typing import Annotated, Literal

import yaml
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict

from flowengine.api.deps import AppContext, get_ctx
from flowengine.api.router_motion import _wrap_errors
from flowengine.config import REPO_CONFIG_DIR
from flowengine.config_store import (
    config_folder, display_file, find_saved, load_yaml, saved_path, storage_dir,
    validate_name, without_commissioning,
)
from flowengine.errors import ConfigError, StateError
from flowengine.parking_store import geometry
from flowengine.schemas import ConfigurationProfile, Procedure, RackConfig
from flowengine.state import State

router = APIRouter(prefix="/api", tags=["editor"])
Context = Annotated[AppContext, Depends(get_ctx)]
Kind = Literal["profiles", "procedures", "racks"]
MODELS = {"profiles": ConfigurationProfile, "procedures": Procedure, "racks": RackConfig}


class TextDocument(BaseModel):
    model_config = ConfigDict(extra="forbid")
    text: str
    revision: str


def source(kind, name):
    validate_name(name)
    path = saved_path(kind, name)
    if path is not None:
        return path
    shipped = REPO_CONFIG_DIR / kind / f"{name}.yaml"
    if kind != "profiles" and shipped.is_file():
        return shipped
    raise ConfigError(f"YAML {name!r} не найден")


def editable_text(kind, path):
    text = path.read_text(encoding="utf-8")
    if kind == "profiles":
        # историю измерений оставляем в файле, но не грузим мегабайты TX/RX в редактор
        text = without_commissioning(text)
    return text.strip() + "\n"


def revision(text):
    return hashlib.sha256(text.encode()).hexdigest()


@router.get("/config/text/{kind}/{name}")
def read_text(kind: Kind, name: str):
    try:
        path = source(kind, name)
        text = editable_text(kind, path)
        return {"text": text, "revision": revision(text), "kind": kind, "name": name,
                "file": display_file(kind, path), "local": path.is_relative_to(storage_dir(kind))}
    except (ConfigError, ValueError, yaml.YAMLError) as exc:
        raise HTTPException(404, str(exc)) from exc


@router.put("/config/text/{kind}/{name}")
async def write_text(kind: Kind, name: str, body: TextDocument, ctx: Context):
    if ctx.runner.status["running"] or ctx.state.state in {State.MOVING, State.HOMING, State.ABORTING} or ctx.sender.manual_session:
        raise HTTPException(409, "Дождитесь завершения операции перед сохранением")
    if kind == "profiles" and name == "default":
        raise HTTPException(400, "Сначала сохраните личный профиль на странице профилей")
    try:
        path = source(kind, name)
        before = editable_text(kind, path)
        if revision(before) != body.revision:
            raise HTTPException(409, "Конфиг уже изменён в другом окне. Скопируйте свои правки и перечитайте файл")
        data = yaml.safe_load(body.text)
        if not isinstance(data, dict) or data.get("name") != name:
            raise ValueError("Корень YAML — объект; поле name должно совпадать с выбранным файлом")
        text = body.text.rstrip() + "\n"
        if kind == "profiles":
            if "commissioning" in data:
                raise ValueError("История commissioning сохраняется автоматически; уберите её из текста")
            previous = load_yaml(path, ConfigurationProfile)
            data["commissioning"] = [r.model_dump(mode="json") for r in previous.commissioning]
            if previous.commissioning:
                text += yaml.safe_dump({"commissioning": data["commissioning"]}, allow_unicode=True, sort_keys=False)
        MODELS[kind].model_validate(data)
        target = path if path.is_relative_to(storage_dir(kind)) else storage_dir(kind) / path.name
        fd, temporary = tempfile.mkstemp(dir=target.parent, suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                stream.write(text)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, target)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
        saved = editable_text(kind, target)
        return {"saved": True, "revision": revision(saved), "text": saved,
                "file": display_file(kind, target), "local": True, "active_session_changed": False}
    except (ConfigError, ValueError, yaml.YAMLError) as exc:
        raise HTTPException(400, str(exc)) from exc


class ConfigFolderRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    folder: str


class ConfigFileRequest(ConfigFolderRequest):
    name: str


class ConfigCreateRequest(ConfigFileRequest):
    text: str


def check_file_idle(ctx):
    if ctx.runner.status["running"] or ctx.state.state in {State.MOVING, State.HOMING, State.ABORTING} or ctx.sender.manual_session:
        raise StateError("Дождитесь завершения операции перед изменением файлов")


@router.get("/config/files/{kind}")
def config_folders(kind: Kind):
    root = storage_dir(kind).resolve()
    folders = sorted(path.relative_to(root).as_posix() for path in root.rglob("*")
                     if path.is_dir() and path.resolve().is_relative_to(root))
    return {"root": str(root), "folders": ["", *folders]}


@router.post("/config/files/{kind}/folder")
@_wrap_errors
async def create_folder(kind: Kind, body: ConfigFolderRequest, ctx: Context):
    check_file_idle(ctx)
    try:
        path = config_folder(kind, body.folder)
        path.mkdir(parents=True)
        return {"folder": display_file(kind, path)}
    except (ConfigError, OSError) as exc:
        raise ValueError(f"Не удалось создать папку: {exc}") from exc


@router.post("/config/files/{kind}/move")
@_wrap_errors
async def move_config(kind: Kind, body: ConfigFileRequest, ctx: Context):
    check_file_idle(ctx)
    try:
        origin = find_saved(kind, body.name)
        target = config_folder(kind, body.folder) / origin.name
        if target.resolve() != origin.resolve():
            if target.exists():
                raise ValueError("В папке уже есть файл с этим именем")
            origin.rename(target)
        return {"file": display_file(kind, target)}
    except (ConfigError, OSError) as exc:
        raise ValueError(f"Не удалось переместить файл: {exc}") from exc


@router.post("/config/files/{kind}/create")
@_wrap_errors
async def create_config(kind: Kind, body: ConfigCreateRequest, ctx: Context):
    check_file_idle(ctx)
    try:
        name = validate_name(body.name)
        if name == "default" or saved_path(kind, name) or (REPO_CONFIG_DIR / kind / f"{name}.yaml").is_file():
            raise ValueError("Выберите свободное имя YAML")
        text = body.text.strip()
        tree = yaml.compose(text)
        if not isinstance(tree, yaml.MappingNode):
            raise ValueError("Корень YAML должен быть объектом")
        field = next((v for k, v in tree.value if k.value == "name"), None)
        name_text = json.dumps(name)
        if field is None:
            text = f"name: {name_text}\n{text}"
        else:
            text = text[:field.start_mark.index] + name_text + text[field.end_mark.index:]
        MODELS[kind].model_validate(yaml.safe_load(text))
        path = config_folder(kind, body.folder) / f"{name}.yaml"
        with path.open("x", encoding="utf-8", newline="\n") as stream:
            stream.write(text.rstrip() + "\n")
        return {"name": name, "file": display_file(kind, path)}
    except (ConfigError, OSError, yaml.YAMLError) as exc:
        raise ValueError(f"Не удалось создать YAML: {exc}") from exc


@router.post("/config/editor/apply/{name}")
async def apply_text_profile(name: str, ctx: Context):
    from flowengine.api.router_commissioning import apply_profile, idle
    from flowengine.parking import restore_parking
    idle(ctx)
    try:
        profile = load_yaml(find_saved("profiles", name), ConfigurationProfile)
    except ConfigError as exc:
        raise HTTPException(400, str(exc)) from exc
    if (name != ctx.profile_name or geometry(profile.device_map) != geometry(ctx.device_map)
            or profile.runtime.transport != ctx.runtime.transport or profile.runtime.firmware != ctx.runtime.firmware):
        result = await apply_profile(name, ctx)
        result["parking"] = await restore_parking(ctx)
        return result
    old_currents = [axis.driver_run_current_ma for axis in ctx.device_map.axes]
    new_currents = [axis.driver_run_current_ma for axis in profile.device_map.axes]
    if old_currents != new_currents:
        raise HTTPException(409, "Для применения рабочего тока переподключите установку с сохранённым профилем")
    if profile.runtime.motion.configure_firmware:
        raise HTTPException(409, "Для применения без перезапуска требуется configure_firmware: false")
    ctx.queue.configure_default_timeout(profile.runtime.timeouts.ok_default)
    ctx.device_map = ctx.motion._map = ctx.sender._map = profile.device_map
    ctx.runtime, ctx.modes = profile.runtime, profile.modes
    ctx.motion._feedrate_cap = profile.runtime.motion.feedrate_cap
    ctx.sender._timeouts = profile.runtime.timeouts
    ctx.sender._accel_cap = profile.runtime.motion.accel_cap
    ctx.sender._homing._map = profile.device_map
    ctx.sender._homing._timeout = profile.runtime.timeouts.homing
    ctx.sender.valve_commissioning._map = profile.device_map
    ctx.sender.valve_commissioning._timeouts = profile.runtime.timeouts
    ctx.runner._map = profile.device_map
    return {"ok": True, "references_preserved": True, "profile": name, "serial_commands": False}


@router.get("/diagnostics/trace")
async def trace(ctx: Context, after: int = 0, trace_id: str = ""):
    reset = trace_id != ctx.queue.trace_id
    rows = list(ctx.queue.trace)
    return {"trace_id": ctx.queue.trace_id, "reset": reset,
            "latest": ctx.queue.trace_sequence,
            "gap": bool(not reset and rows and after < rows[0]["sequence"] - 1),
            "entries": [r for r in rows if reset or r["sequence"] > after]}
