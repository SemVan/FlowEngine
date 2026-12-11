"""Validated, atomic persistence for user-editable FlowEngine YAML files."""

from __future__ import annotations

import os
import re
import tempfile
from contextlib import suppress
from pathlib import Path, PureWindowsPath
from typing import TypeVar

import yaml
from pydantic import BaseModel

from flowengine.config import user_overlay_dir
from flowengine.errors import ConfigError

T = TypeVar("T", bound=BaseModel)
_SAFE_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")


def validate_name(name: str) -> str:
    if not _SAFE_NAME.fullmatch(name):
        raise ConfigError(
            "name must start with a letter or digit and contain only letters, "
            "digits, underscore, or hyphen (maximum 64 characters)"
        )
    return name


def storage_dir(kind: str) -> Path:
    if kind not in {"procedures", "profiles", "racks"}:
        raise ConfigError(f"unsupported config kind {kind!r}")
    path = user_overlay_dir() / kind
    path.mkdir(parents=True, exist_ok=True)
    return path


def save_yaml(kind: str, name: str, model: BaseModel) -> Path:
    """Atomically replace one validated model without accepting arbitrary paths."""
    path = saved_path(kind, name) or storage_dir(kind) / f"{name}.yaml"
    payload = yaml.safe_dump(
        model.model_dump(mode="json", exclude_none=kind != "profiles"),
        allow_unicode=True,
        sort_keys=False,
    )
    if kind == "profiles" and path.is_file():
        # запись очередного результата не должна стирать комментарии инженера в конфиге
        try:
            previous = load_yaml(path, type(model))
            if previous.model_dump(exclude={"commissioning"}) == model.model_dump(exclude={"commissioning"}):
                editable = without_commissioning(path.read_text(encoding="utf-8"))
                history = model.model_dump(mode="json").get("commissioning", [])
                payload = editable + yaml.safe_dump({"commissioning": history}, allow_unicode=True, sort_keys=False)
        except ConfigError:
            pass
    fd, temporary = tempfile.mkstemp(prefix=f".{name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    except Exception:
        with suppress(FileNotFoundError):
            os.unlink(temporary)
        raise
    return path


def without_commissioning(text: str) -> str:
    tree = yaml.compose(text)
    if not isinstance(tree, yaml.MappingNode):
        raise ConfigError("YAML root must be a mapping")
    for key, value in tree.value:
        if key.value == "commissioning":
            text = text[:key.start_mark.index] + text[value.end_mark.index:]
            break
    return text.strip() + "\n"


def load_yaml(path: Path, model: type[T]) -> T:
    try:
        data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
        if model.__name__ == "ConfigurationProfile":
            from flowengine.profile_migration import migrate_configuration_profile_data
            data = migrate_configuration_profile_data(data)
        return model.model_validate(data)
    except Exception as exc:
        raise ConfigError(f"invalid {model.__name__} in {path.name}: {exc}") from exc


def config_folder(kind: str, folder: str = "") -> Path:
    root = storage_dir(kind).resolve()
    relative = PureWindowsPath(folder)
    if relative.anchor or ".." in relative.parts or any(
        re.search(r'[<>:"|?*\x00-\x1f]', part) for part in relative.parts
    ):
        raise ConfigError("выберите папку внутри раздела конфигов")
    path = root.joinpath(*relative.parts).resolve()
    if not path.is_relative_to(root):
        raise ConfigError("выберите папку внутри раздела конфигов")
    return path


def list_saved(kind: str) -> list[Path]:
    root = storage_dir(kind)
    return sorted(path for path in root.rglob("*.yaml")
                  if path.is_file() and path.resolve().is_relative_to(root.resolve()))


def saved_path(kind: str, name: str) -> Path | None:
    validate_name(name)
    root = storage_dir(kind)
    matches = [path for path in root.rglob(f"{name}.yaml")
               if path.is_file() and path.resolve().is_relative_to(root.resolve())]
    if len(matches) > 1:
        files = ", ".join(path.relative_to(root).as_posix() for path in sorted(matches))
        raise ConfigError(f"одинаковые имена YAML: {files}")
    return matches[0] if matches else None


def find_saved(kind: str, name: str) -> Path:
    path = saved_path(kind, name)
    if path is None:
        raise ConfigError(f"saved {kind[:-1]} {name!r} not found")
    return path


def display_file(kind: str, path: Path) -> str:
    root = storage_dir(kind).absolute()
    path = path.absolute()
    return path.relative_to(root).as_posix() if path.is_relative_to(root) else path.name
