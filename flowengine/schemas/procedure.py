"""Procedure DSL — a deliberately small, declarative format.

Procedures are YAML files with parameters, nested calls and bounded repeats.
Arbitrary expressions, branching and unbounded loops are not supported.
"""

from __future__ import annotations

import re
from typing import Annotated, Any, Literal, cast

from pydantic import BaseModel, ConfigDict, Field, model_validator

ParameterReference = Annotated[str, Field(pattern=r"^\$\{[A-Za-z_][A-Za-z0-9_]*\}$")]
NumberValue = float | ParameterReference


class _Step(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, allow_inf_nan=False)

    title: str | None = None

    @model_validator(mode="after")
    def check_numeric_fields(self):
        for name in (
            "feedrate",
            "duration_s",
            "seconds",
            "acceleration",
            "volume_ul",
            "flow_ul_min",
            "search_distance",
            "backoff",
            "reference_feedrate",
        ):
            value = getattr(self, name, None)
            if isinstance(value, (int, float)) and value <= 0:
                raise ValueError(f"{name} must be positive")
        tolerance = getattr(self, "tolerance_pulses", None)
        if isinstance(tolerance, (int, float)) and tolerance < 0:
            raise ValueError("tolerance_pulses must be nonnegative")
        return self


class MoveStep(_Step):
    op: Literal["move"]
    axis: str
    to: NumberValue | None = None
    by: NumberValue | None = None
    feedrate: NumberValue | None = None
    duration_s: NumberValue | None = None
    units: Literal["axis", "steps"] = "axis"
    speed_units: Literal["axis/min", "axis/s", "steps/s"] = "axis/min"
    acceleration: NumberValue | None = None

    @model_validator(mode="after")
    def _check_exactly_one(self) -> MoveStep:
        if (self.to is None) == (self.by is None):
            raise ValueError("`move` requires exactly one of `to` or `by`")
        if self.duration_s is not None and self.feedrate is not None:
            raise ValueError("choose duration_s OR feedrate")
        return self


class MoveForStep(_Step):
    op: Literal["move_for"]
    axis: str
    direction: Literal[-1, 1] = 1
    feedrate: NumberValue
    seconds: NumberValue
    speed_units: Literal["axis/min", "axis/s", "steps/s"] = "axis/min"
    acceleration: NumberValue | None = None


class AxisFeed(_Step):
    direction: Literal[-1, 1] = 1
    feedrate: NumberValue
    speed_units: Literal["axis/min", "axis/s", "steps/s"] = "axis/min"


class MoveMultiForStep(_Step):
    op: Literal["move_multi_for"]
    axes: dict[str, AxisFeed] = Field(min_length=2)
    seconds: NumberValue
    acceleration: NumberValue | None = None


class MoveMultiStep(_Step):
    op: Literal["move_multi"]
    axes: dict[str, NumberValue]
    feedrate: NumberValue | None = None
    relative: bool = False
    duration_s: NumberValue | None = None
    axis_feedrates: dict[str, NumberValue] | None = None
    acceleration: NumberValue | None = None

    @model_validator(mode="after")
    def valid_axes(self) -> MoveMultiStep:
        if not self.axes:
            raise ValueError("move_multi requires nonempty axes")
        if self.duration_s is not None and self.feedrate is not None:
            raise ValueError("choose duration_s OR feedrate")
        if self.axis_feedrates is not None:
            if self.duration_s is not None or self.feedrate is not None:
                raise ValueError("choose individual speeds OR common feedrate/duration")
            if set(self.axis_feedrates) != set(self.axes):
                raise ValueError("individual speeds must be specified for every selected axis")
            if any(isinstance(v, (float, int)) and v <= 0 for v in self.axis_feedrates.values()):
                raise ValueError("individual speeds must be positive")
        return self


class PumpStep(_Step):
    op: Literal["pump"]
    name: str
    volume_ul: NumberValue
    flow_ul_min: NumberValue
    direction: Literal["dispense", "aspirate"] = "dispense"
    acceleration: NumberValue | None = None


class PumpDose(_Step):
    volume_ul: NumberValue
    flow_ul_min: NumberValue
    direction: Literal["dispense", "aspirate"] = "dispense"


class PumpMultiStep(_Step):
    op: Literal["pump_multi"]
    pumps: dict[str, PumpDose] = Field(min_length=2)
    acceleration: NumberValue | None = None


class MotorsStep(_Step):
    op: Literal["motors"]
    enabled: bool
    axes: list[str] | None = None


class ReadSensorsStep(_Step):
    op: Literal["read_sensors"]
    names: list[str] | None = Field(default=None, min_length=1)
    require_available: bool = False
    samples: int = Field(default=1, ge=1, le=1000, strict=True)
    interval_s: float = Field(default=1.0, ge=0.1, le=3600)


class SeekStep(_Step):
    op: Literal["seek"]
    axis: str
    channel: str
    by: NumberValue
    feedrate: NumberValue
    zero: bool = False


class ValveCalibrationStep(_Step):
    op: Literal["calibrate_valve"]
    axis: str
    channel: str
    search_distance: NumberValue
    feedrate: NumberValue
    backoff: NumberValue
    repeats: int = Field(default=3, ge=1, le=20)


class ReferenceTestStep(_Step):
    op: Literal["test_reference"]
    axis: str
    channel: str
    by: NumberValue
    feedrate: NumberValue
    reference_feedrate: NumberValue
    backoff: NumberValue
    tolerance_pulses: NumberValue
    acceleration: NumberValue | None = None
    repeats: int = Field(default=3, ge=1, le=20)


class HomeStep(_Step):
    op: Literal["home"]
    axes: list[str] | None = Field(default=None, description="None = home all axes.")
    only_if_needed: bool = False


class DwellStep(_Step):
    op: Literal["dwell"]
    seconds: NumberValue

    @model_validator(mode="after")
    def positive_seconds(self) -> DwellStep:
        if isinstance(self.seconds, (int, float)) and self.seconds <= 0:
            raise ValueError("dwell seconds must be positive")
        return self


class SetParamStep(_Step):
    op: Literal["set_param"]
    name: str
    value: float | int | str | bool


class SetValvesStep(_Step):
    op: Literal["set_valves"]
    positions: dict[str, Annotated[str, Field(min_length=1)]] = Field(min_length=2)


class SetValveStep(_Step):
    op: Literal["set_valve"]
    name: str
    position: str = Field(min_length=1)
    feedrate: NumberValue | None = None
    acceleration: NumberValue | None = None


ParallelMotion = Annotated[SetValveStep | MoveStep | MoveForStep | PumpStep, Field(discriminator="op")]


class ParallelStep(_Step):
    op: Literal["parallel"]
    steps: list[ParallelMotion] = Field(min_length=2, max_length=25)
    acceleration: NumberValue | None = None


class RequireReferenceStep(_Step):
    op: Literal["require_reference"]
    axes: list[str] = Field(min_length=1)


class HomeValveStep(_Step):
    op: Literal["home_valve"]
    name: str
    only_if_needed: bool = False


class WaitPressureStep(_Step):
    """Phase 3. Loader accepts this in Phase 2; runner refuses to execute it."""

    op: Literal["wait_pressure"]
    cmp: Literal["<", ">", "between"]
    value: float | None = None
    min: float | None = None
    max: float | None = None
    timeout: float = Field(gt=0)


class LogStep(_Step):
    op: Literal["log"]
    message: str


class CheckpointStep(_Step):
    op: Literal["checkpoint"]
    name: str


class RequireSetupStep(_Step):
    op: Literal["require_setup"]
    message: str = Field(min_length=1)


class CallStep(_Step):
    """Invoke another named procedure with an explicit parameter mapping."""

    op: Literal["call"]
    procedure: str = Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
    parameters: dict[str, float | int | str | bool] = Field(default_factory=dict)


class LoopRamp(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, allow_inf_nan=False)
    start: Annotated[float, Field(strict=True)]
    increment: Annotated[float, Field(strict=True)]


class LoopLaw(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, allow_inf_nan=False)
    kind: Literal["law"]
    law: Literal["linear", "ease_in", "ease_out", "ease_in_out"]
    start: Annotated[float, Field(strict=True)]
    end: Annotated[float, Field(strict=True)]


class LoopCurvePoint(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, allow_inf_nan=False)
    repeat: Annotated[int, Field(strict=True, ge=1, le=1000)]
    value: Annotated[float, Field(strict=True)]


class LoopCurve(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)
    kind: Literal["curve"]
    interpolation: Literal["linear", "smooth", "step"]
    points: list[LoopCurvePoint] = Field(min_length=1, max_length=1000)

    @model_validator(mode="after")
    def check_point_order(self):
        if any(a.repeat >= b.repeat for a, b in zip(self.points, self.points[1:])):
            raise ValueError("curve point repeats must be strictly increasing")
        return self


class _RepeatSettings(_Step):
    times: int | ParameterReference
    overrides: dict[
        Annotated[str, Field(pattern=r"^[1-9][0-9]{0,3}$")],
        dict[str, bool | int | float | str],
    ] = Field(default_factory=dict)
    ramps: dict[str, LoopRamp | LoopLaw | LoopCurve] = Field(default_factory=dict)

    @model_validator(mode="after")
    def check_iterations(self):
        if isinstance(self.times, int) and not 1 <= self.times <= 1000:
            raise ValueError("repeat times must be between 1 and 1000")
        if isinstance(self.times, int) and any(int(i) > self.times for i in self.overrides):
            raise ValueError("override iteration exceeds loop times")
        if isinstance(self.times, int) and any(
            isinstance(rule, LoopCurve) and rule.points[-1].repeat > self.times
            for rule in self.ramps.values()
        ):
            raise ValueError("curve point repeat exceeds loop times")
        return self


class RepeatStep(_RepeatSettings):
    """Repeat a reusable named procedure a bounded number of times."""

    op: Literal["repeat"]
    procedure: str = Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
    parameters: dict[str, float | int | str | bool] = Field(default_factory=dict)

    source_revision: Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")] | None = None

    @model_validator(mode="after")
    def require_source_revision(self):
        if (self.overrides or self.ramps) and self.source_revision is None:
            raise ValueError("named repeat settings require source_revision")
        return self


class RepeatInlineStep(_RepeatSettings):
    op: Literal["repeat_inline"]
    times: Annotated[int, Field(strict=True, ge=1, le=1000)] | ParameterReference
    steps: list[Step] = Field(min_length=1)


class ProcedureParameter(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, allow_inf_nan=False)

    type: Literal["number", "integer", "string", "boolean"]
    description: str = ""
    default: float | int | str | bool | None = None
    minimum: float | None = None
    maximum: float | None = None

    def validate_value(self, name: str, value: Any) -> float | int | str | bool:
        if self.type == "number" and (
            not isinstance(value, (int, float)) or isinstance(value, bool)
        ):
            raise ValueError(f"parameter {name!r} must be a number")
        if self.type == "integer" and (not isinstance(value, int) or isinstance(value, bool)):
            raise ValueError(f"parameter {name!r} must be an integer")
        if self.type == "string" and not isinstance(value, str):
            raise ValueError(f"parameter {name!r} must be a string")
        if self.type == "boolean" and not isinstance(value, bool):
            raise ValueError(f"parameter {name!r} must be a boolean")
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            if self.minimum is not None and value < self.minimum:
                raise ValueError(f"parameter {name!r} is below {self.minimum}")
            if self.maximum is not None and value > self.maximum:
                raise ValueError(f"parameter {name!r} is above {self.maximum}")
        return cast("float | int | str | bool", value)


Step = Annotated[
    MoveStep
    | MoveForStep
    | MoveMultiForStep
    | MoveMultiStep
    | HomeStep
    | RequireReferenceStep
    | DwellStep
    | SetParamStep
    | SetValveStep
    | SetValvesStep
    | HomeValveStep
    | WaitPressureStep
    | LogStep
    | CheckpointStep
    | PumpStep
    | PumpMultiStep
    | MotorsStep
    | ReadSensorsStep
    | SeekStep
    | ValveCalibrationStep
    | ReferenceTestStep
    | CallStep
    | RepeatStep
    | RepeatInlineStep
    | ParallelStep
    | RequireSetupStep,
    Field(discriminator="op"),
]


RepeatInlineStep.model_rebuild()


class Procedure(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, allow_inf_nan=False)

    name: str = Field(min_length=1)
    title: str = ""
    description: str = ""
    version: int = 1
    draft: bool = False
    parameters: dict[str, ProcedureParameter] = Field(default_factory=dict)
    steps: list[Step]

    def resolve(
        self,
        supplied: dict[str, Any] | None = None,
        *,
        allow_draft: bool = False,
    ) -> Procedure:
        """Resolve exact `${name}` placeholders and revalidate executable steps.

        Drafts are rejected for a complete run, but the editor may resolve them
        for preview and deliberate one-step-at-a-time commissioning.
        """
        if self.draft and not allow_draft:
            raise ValueError(f"procedure {self.name!r} is a draft")
        values = supplied or {}
        unknown = set(values) - set(self.parameters)
        if unknown:
            raise ValueError("unknown parameters: " + ", ".join(sorted(unknown)))
        resolved: dict[str, float | int | str | bool] = {}
        for name, definition in self.parameters.items():
            value = values.get(name, definition.default)
            if value is None:
                raise ValueError(f"required parameter {name!r} is missing")
            resolved[name] = definition.validate_value(name, value)

        marker = re.compile(r"^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$")

        def substitute(value: Any) -> Any:
            if isinstance(value, str):
                match = marker.fullmatch(value)
                if match:
                    name = match.group(1)
                    if name not in resolved:
                        raise ValueError(f"step references undefined parameter {name!r}")
                    return resolved[name]
                return value
            if isinstance(value, list):
                return [substitute(item) for item in value]
            if isinstance(value, dict):
                return {key: substitute(item) for key, item in value.items()}
            return value

        data = self.model_dump()
        data["steps"] = substitute(data["steps"])
        data["parameters"] = {}
        data["draft"] = False
        return Procedure.model_validate(data)
