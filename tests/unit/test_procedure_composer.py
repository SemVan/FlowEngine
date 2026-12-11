"""Nested procedure composition."""

from __future__ import annotations

import pytest

from flowengine.errors import ProcedureError
from flowengine.procedures import expand_procedure
from flowengine.schemas import Procedure


def test_call_expands_child_and_maps_parent_parameters():
    procedures = {
        "wash_pump": Procedure.model_validate(
            {
                "name": "wash_pump",
                "parameters": {"distance": {"type": "number"}},
                "steps": [
                    {"op": "move", "axis": "X", "by": "${distance}"},
                    {"op": "log", "message": "washed"},
                ],
            }
        )
    }
    parent = Procedure.model_validate(
        {
            "name": "analysis",
            "parameters": {"wash_distance": {"type": "number", "default": 4.0}},
            "steps": [
                {
                    "op": "call",
                    "procedure": "wash_pump",
                    "parameters": {"distance": "${wash_distance}"},
                }
            ],
        }
    )

    expanded = expand_procedure(parent, procedures.__getitem__)

    assert [step.op for step in expanded.procedure.steps] == ["move", "log"]
    assert expanded.procedure.steps[0].by == 4.0  # type: ignore[union-attr]
    assert expanded.step_paths == [
        "analysis step 1 → wash_pump step 1",
        "analysis step 1 → wash_pump step 2",
    ]


def test_recursive_call_is_rejected():
    procedures = {
        "a": Procedure(name="a", steps=[{"op": "call", "procedure": "b"}]),
        "b": Procedure(name="b", steps=[{"op": "call", "procedure": "a"}]),
    }
    with pytest.raises(ProcedureError, match="a → b → a"):
        expand_procedure(procedures["a"], procedures.__getitem__)


def test_nested_draft_blocks_full_run_but_can_be_previewed():
    child = Procedure(name="child", draft=True, steps=[{"op": "log", "message": "x"}])
    parent = Procedure(name="parent", steps=[{"op": "call", "procedure": "child"}])
    with pytest.raises(ValueError, match=r"child.*draft"):
        expand_procedure(parent, lambda _name: child)
    assert len(expand_procedure(parent, lambda _name: child, allow_draft=True).procedure.steps) == 1


def test_repeat_expands_nested_procedure_and_preserves_iteration_paths():
    child = Procedure(name="child", steps=[{"op": "log", "message": "once"}])
    parent = Procedure(
        name="parent",
        parameters={"cycles": {"type": "integer", "default": 3, "minimum": 1}},
        steps=[{"op": "repeat", "procedure": "child", "times": "${cycles}"}],
    )
    expanded = expand_procedure(parent, lambda _name: child)
    assert [step.op for step in expanded.procedure.steps] == ["log", "log", "log"]
    assert expanded.step_paths == [
        "parent step 1 → repeat 1/3 → child step 1",
        "parent step 1 → repeat 2/3 → child step 1",
        "parent step 1 → repeat 3/3 → child step 1",
    ]

def test_inline_repeats_keep_paths_and_apply_ramps_before_exact_values():
    child = {"op": "dwell", "seconds": 1}
    multi = {"op": "move_multi_for", "axes": {"X": {"feedrate": 2}, "Y": {"feedrate": 3}}, "seconds": 1}
    inner = {"op": "repeat_inline", "title": "Inner", "times": 2, "steps": [child]}
    loop = {
        "op": "repeat_inline", "times": "${count}", "steps": [child, multi, inner],
        "ramps": {"1.seconds": {"start": 2, "increment": 0.5}},
        "overrides": {"2": {"1.seconds": 9, "2.axes.X.feedrate": 60}},
    }
    source = Procedure(
        name="main", parameters={"count": {"type": "integer", "default": 3}}, steps=[loop]
    )
    expanded = expand_procedure(source, {}.__getitem__)
    steps = expanded.procedure.steps
    assert [s.seconds for s in steps[::4]] == [2, 9, 3]
    assert [s.axes["X"].feedrate for s in steps[1::4]] == [2, 60, 2]
    assert "repeat 2/3" in expanded.step_paths[7]
    assert expanded.step_paths[7].endswith("repeat 2/2 → Inner step 1")
    assert source.steps[0].steps[0].seconds == 1
    with pytest.raises(ProcedureError, match="exceeds 5 steps"):
        expand_procedure(source, {}.__getitem__, max_steps=5)
    with pytest.raises(ProcedureError, match="nesting exceeds 2"):
        expand_procedure(source, {}.__getitem__, max_depth=2)


@pytest.mark.parametrize("changes", [
    {"overrides": {"1": {"1.op": "log"}}},
    {"overrides": {"2": {"1.seconds": "3"}}},
    {"overrides": {"1": {"1.missing": True}}},
    {"overrides": {"1": {"2.seconds": 2}}},
    {"ramps": {"1.seconds": {"start": 1, "increment": -2}}},
])
def test_bad_inline_variants_are_rejected_with_iteration(changes):
    step = {"op": "repeat_inline", "times": 2, "steps": [{"op": "dwell", "seconds": 1}], **changes}
    with pytest.raises(ProcedureError, match="repeat [12]/2"):
        expand_procedure(Procedure(name="bad", steps=[step]), {}.__getitem__)


def test_invalid_override_iteration_rejected_after_parameter_resolution():
    step = {"op": "repeat_inline", "times": "${n}", "steps": [{"op": "dwell", "seconds": 1}],
            "overrides": {"3": {"1.seconds": 1}}}
    source = Procedure(name="bad", steps=[step], parameters={"n": {"type": "integer", "default": 2}})
    with pytest.raises(ValueError, match="iteration exceeds"):
        expand_procedure(source, {}.__getitem__)

def _curve(interpolation="linear", keys=((2, 1), (6, 9))):
    return {"kind": "curve", "interpolation": interpolation,
            "points": [{"repeat": repeat, "value": value} for repeat, value in keys]}


def _loop_source(rule, count, **settings):
    return Procedure(name="main", parameters={"n": {"type": "integer", "default": count}}, steps=[{
        "op": "repeat_inline", "times": "${n}", "steps": [{"op": "dwell", "seconds": 1}],
        "ramps": {"1.seconds": rule}, **settings,
    }])


@pytest.mark.parametrize(("law", "second"), [
    ("linear", 3), ("ease_in", 1.5), ("ease_out", 4.5), ("ease_in_out", 2.25),
])
def test_loop_law_endpoints_and_exact_override(law, second):
    rule = {"kind": "law", "law": law, "start": 1, "end": 9}
    loop = _loop_source(rule, 5, overrides={"3": {"1.seconds": 30}})
    steps = expand_procedure(loop, {}.__getitem__).procedure.steps
    assert [steps[i].seconds for i in [0, 1, 2, 4]] == [1, second, 30, 9]
    assert expand_procedure(_loop_source(rule, 1), {}.__getitem__).procedure.steps[0].seconds == 1


@pytest.mark.parametrize(("mode", "expected"), [
    ("linear", [1, 1, 3, 5, 7, 9, 9]),
    ("smooth", [1, 1, 2.25, 5, 7.75, 9, 9]),
    ("step", [1, 1, 1, 1, 1, 9, 9]),
])
def test_curve_interpolation_holds_outside_keys(mode, expected):
    result = expand_procedure(_loop_source(_curve(mode), 7), {}.__getitem__)
    assert [step.seconds for step in result.procedure.steps] == expected


@pytest.mark.parametrize("rule", [
    _curve(keys=[]), _curve(keys=[(1, 1), (1, 2)]), _curve(keys=[(2, 1), (1, 2)]),
    _curve(keys=[(0, 1)]), _curve(keys=[(1.5, 2)]), _curve(keys=[(True, 1)]),
    _curve(keys=[(8, 2)]), _curve(keys=[(1, float("inf"))]), _curve(keys=[(1, "3")]),
    _curve("other"), {"kind": "law", "law": "other", "start": 1, "end": 2},
    {"kind": "law", "law": "linear", "start": False, "end": 2},
    {"kind": "law", "law": "linear", "start": 1, "end": float("nan")},
])
def test_invalid_loop_rules_rejected(rule):
    with pytest.raises(ValueError):
        expand_procedure(_loop_source(rule, 7), {}.__getitem__)
