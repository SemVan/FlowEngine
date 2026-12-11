import asyncio
import threading

import httpx
import pytest

from flowengine.app import create_app
from flowengine.config import AppSettings
from flowengine.config_store import save_yaml
from flowengine.loaders import load_device_map, load_runtime
from flowengine.schemas import ConfigurationProfile
from flowengine.state import State


@pytest.mark.asyncio
@pytest.mark.parametrize(("module", "function", "path"), [
    ("router_axis_calibration", "load_yaml", "/api/axis-calibration/readiness"),
    ("router_config", "load_yaml", "/api/config/profiles"),
    ("router_config", "load_yaml", "/api/config/profiles/bench"),
    ("router_editor", "editable_text", "/api/config/text/profiles/bench"),
    ("router_commissioning", "saved", "/api/commissioning/active"),
    ("router_commissioning", "saved", "/api/commissioning/profiles/bench/readiness"),
    ("router_commissioning", "saved", "/api/commissioning/profiles/bench/bundle"),
])
async def test_slow_profile_read_keeps_stop_responsive(tmp_path, monkeypatch, module, function, path):
    monkeypatch.setenv("FLOWENGINE_CONFIG_DIR", str(tmp_path))
    profile = ConfigurationProfile(name="bench", device_map=load_device_map(), runtime=load_runtime())
    save_yaml("profiles", "bench", profile)
    app = create_app(AppSettings(mock=True, profile="bench"))
    async with app.router.lifespan_context(app):
        import importlib
        target = importlib.import_module(f"flowengine.api.{module}")
        original = getattr(target, function)
        entered, release = threading.Event(), threading.Event()

        def slow_read(*args, **kwargs):
            entered.set()
            release.wait(timeout=5)
            return original(*args, **kwargs)

        monkeypatch.setattr(target, function, slow_read)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            pending = asyncio.create_task(client.get(path))
            try:
                assert await asyncio.to_thread(entered.wait, 1)
                assert not pending.done(), "чтение профиля заблокировало цикл обработки команд"
                response = await asyncio.wait_for(client.post("/api/stop"), timeout=1)
                assert response.status_code == 200, response.text
                assert app.state.ctx.state.state == State.ERRORED
                assert not pending.done()
                assert any("M410" in row["line"] for row in app.state.ctx.queue.trace)
            finally:
                release.set()
                response = await pending
            assert response.status_code == 200, response.text


@pytest.mark.asyncio
@pytest.mark.parametrize("state", [State.HOMING, State.MOVING])
async def test_readiness_uses_active_settings_during_motion(tmp_path, monkeypatch, state):
    monkeypatch.setenv("FLOWENGINE_CONFIG_DIR", str(tmp_path))
    profile = ConfigurationProfile(name="bench", device_map=load_device_map(), runtime=load_runtime())
    save_yaml("profiles", "bench", profile)
    app = create_app(AppSettings(mock=True, profile="bench"))
    async with app.router.lifespan_context(app):
        from flowengine.api import router_axis_calibration
        reads = []
        monkeypatch.setattr(router_axis_calibration, "load_yaml", lambda *args: reads.append(args))
        await app.state.ctx.state.transition(state)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            response = await client.get("/api/axis-calibration/readiness")
        assert response.status_code == 200
        assert response.json()["profile"] == "bench"
        assert not reads
