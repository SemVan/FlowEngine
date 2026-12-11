import time

import pytest
from fastapi.testclient import TestClient

from flowengine.app import create_app
from flowengine.config import AppSettings
from tests.conftest import use_firmware_home_axes


@pytest.fixture
def bench(tmp_path, monkeypatch):
    monkeypatch.setenv("FLOWENGINE_CONFIG_DIR", str(tmp_path))
    with TestClient(create_app(AppSettings(mock=True, log_level="WARNING"))) as client:
        ctx = client.app.state.ctx
        use_firmware_home_axes(ctx)
        ctx.transport._latency = 0
        yield client, ctx.transport


def _parallel_pumps():
    return {"op": "parallel", "steps": [
        {"op": "move_for", "axis": "X", "feedrate": 120, "seconds": 2},
        {"op": "move_for", "axis": "Y", "direction": -1, "feedrate": 60, "seconds": 1},
    ]}


def _completed(client):
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        status = client.get("/api/procedures/status").json()
        if not status["running"]:
            return status
        time.sleep(.01)
    pytest.fail("parallel procedure did not finish")


def test_parallel_pumps_keep_individual_times_in_inline_repeat(bench):
    client, transport = bench
    url = "/api/procedures/parallel_cycle"
    procedure = {"name": "parallel_cycle", "steps": [
        {"op": "home", "axes": ["X", "Y"]},
        {"op": "move", "axis": "Y", "to": 10, "feedrate": 120},
        {"op": "repeat_inline", "times": 2, "steps": [_parallel_pumps()],
         "overrides": {"2": {"1.steps.1.seconds": 1}}},
    ]}
    assert client.put(url, json=procedure).is_success
    assert client.get(url).json()["steps"][2]["overrides"] == {"2": {"1.steps.1.seconds": 1}}
    before = len(transport.commands)
    result = client.post(url + "/preview", json={})
    assert result.is_success, result.text
    preview = result.json()
    assert not preview["execution_issues"] and not preview["readiness_issues"]
    assert [[child["seconds"] for child in block["steps"]] for block in preview["steps"][2:]] == [[2, 1], [1, 1]]
    assert len(transport.commands) == before

    response = client.post(url + "/run", json={})
    assert response.is_success, response.text
    status = _completed(client)
    assert status["error"] is None, status
    positions = client.get("/api/state").json()["positions"]
    assert (positions["X"], positions["Y"]) == pytest.approx((6, 8))
    moves = [line.split()[1:] for line in transport.commands[before:] if line.startswith("G1 ")]
    axes_in_moves = [{token[0] for token in move if token[0] in "XY"} for move in moves]
    assert axes_in_moves == [{"Y"}, {"X", "Y"}, {"X"}, {"X", "Y"}]
    assert [entry["op"] for entry in status["results"][-2:]] == ["parallel", "parallel"]


def test_invalid_parallel_axes_refuse_preview_as_executable_and_run(bench):
    client, transport = bench
    url = "/api/procedures/duplicate_axis"
    group = _parallel_pumps()
    group["steps"][1]["axis"] = "X"
    assert client.put(url, json={"name": "duplicate_axis", "steps": [group]}).is_success
    before = list(transport.commands)
    preview = client.post(url + "/preview", json={})
    assert preview.is_success
    assert preview.json()["execution_issues"]
    assert client.post(url + "/run", json={}).status_code == 409
    assert client.post(url + "/steps/1/run", json={}).status_code == 409
    assert transport.commands == before


@pytest.mark.parametrize("field", ["1.steps.0.seconds", "1.steps.3.seconds", "1.steps.1.op", "1.steps.2"])
def test_loop_cannot_change_parallel_block_structure(bench, field):
    client, transport = bench
    url = "/api/procedures/invalid_field"
    procedure = {"name": "invalid_field", "steps": [
        {"op": "repeat_inline", "times": 2, "steps": [_parallel_pumps()],
         "overrides": {"2": {field: 1}}},
    ]}
    assert client.put(url, json=procedure).is_success
    before = list(transport.commands)
    preview = client.post(url + "/preview", json={})
    assert preview.status_code == 409
    assert field in preview.json()["detail"]
    assert transport.commands == before
