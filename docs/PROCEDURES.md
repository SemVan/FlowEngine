# Procedures DSL

Procedures are YAML files. Shipped examples live in `config/procedures/*.yaml`. Procedures saved in the web UI live in the user's FlowEngine config directory and shadow shipped files with the same name. The runner executes `steps` in order after expanding named calls and bounded loops with the supplied parameters.

## File format

```yaml
name: prime_sample
description: "Prime the sample line"
version: 1
steps:
  - op: home
    axes: [X]
  - op: set_valve
    name: sample_valve
    position: A
  - op: move
    axis: X
    by: 30.0
    feedrate: 300.0
  - op: dwell
    seconds: 2
  - op: log
    message: "primed"
```

`name`, `version`, and `steps` are required. `description` is recommended but optional. Set `draft: true` while commissioning a procedure. A draft cannot be run end-to-end, but its steps can be previewed and deliberately run one at a time from the developer workbench.

## Developer workbench

Start in mock mode and open `http://127.0.0.1:8765/procedures`:

```bash
./scripts/run_mock.sh
```

The page supports the commissioning workflow:

1. Open a supplied draft or create a new one.
2. Use **Добавить шаг** to append an action. The row menu can insert an action before or after a step. Open a group and use **Добавить внутрь** to fill it. Drag steps to reorder them or use **Выбрать место** from the row menu.
3. Use **Для разработчика** to open the saved YAML or edit the current procedure as JSON.
4. Save to validate the complete document.
5. Enter run parameters and use **Save & preview** to see the resolved steps without controller commands.
6. Use **Run only this step** to commission one selected step. On real hardware this still requires the global motion interlock, homing where applicable, and an explicit browser confirmation.
7. Clear `draft` only after the individual steps and their ordering have been checked. Only then can **Run complete procedure** start the full sequence.

The four supplied fluidics procedures are intentionally incomplete examples. Their real device names, signed pump travel, speeds, and valve calibration must be filled during hardware commissioning.

## Inline loops

Create a **Цикл** step and place actions inside it. Select the loop and open **Матрица и график** to change individual values or set a rule in the graph. The matrix and graph edit the same saved parameters.

```yaml
steps:
  - op: repeat_inline
    title: Example series
    times: 50
    steps:
      - op: dwell
        seconds: 2
    ramps:
      1.seconds: {start: 2, increment: 0.1}
    overrides:
      '50': {1.seconds: 8}
```

`1.seconds` points to the first child step and its `seconds` field. Both the child index and repeat number start at 1. A manual override wins over the linear rule for that repeat. Steps without a rule or override use their original values. Preview validates the expanded plan using the same expansion as execution.

A named `repeat` can use the same matrix. It still calls the referenced procedure. The editor records `source_revision` when creating per-repeat values or rules. If the referenced steps or parameter definitions change, preview requires reviewing the settings before execution.

The graph offers individual **Точки**, presets under **Закон**, and editable keys under **Кривая**. Select a repeat on the graph or in the matrix. Curves support linear, smooth and stepped interpolation. Points specify a repeat number and value. Outside the keyed section, the curve holds the nearest endpoint. A manual override still wins on its repeat. The `ramps` entries also accept these shapes:

```yaml
1.seconds: {kind: law, law: ease_in_out, start: 2, end: 5}
2.seconds:
  kind: curve
  interpolation: smooth
  points: [{repeat: 1, value: 1}, {repeat: 25, value: 4}, {repeat: 50, value: 2}]
```

## Parallel movement

Create an **Одновременно** block and drop single-axis actions into it. The row menu can also group an action with the next compatible one. **Дополнительно → Вид шагов** switches between a compact list and a fully expanded tree. Both views edit the same steps.

```yaml
steps:
  - op: parallel
    steps:
      - {op: move_for, axis: X, direction: 1, feedrate: 120, seconds: 3}
      - {op: move_for, axis: Y, direction: -1, feedrate: 60, seconds: 7}
```

The controller starts compatible axes together, then continues with the remaining axes as individual paths end. Feedrates and durations are nominal. The same block accepts valve positions, positional moves and calibrated pump doses. Each block contains either valves with their shared-switch guard or compatible non-valve axes. The preflight reports unsupported combinations before starting.

A loop matrix field such as `1.steps.2.seconds` changes the duration of the second branch in its first step. Existing YAML with the older coordinated operations remains readable and executable.

## Run parameters

Open **Переменные** from the procedure, or **Переменные цикла** from its settings to see the values used by that loop. A numeric field's **Переменная** button can select an existing variable or create and bind a new one using the current number as its default.

Declare parameters at the top level and reference them as an entire value using `${name}`:

```yaml
draft: true
parameters:
  pump_axis:
    type: string
    default: X
  travel:
    type: number
    default: null
    minimum: -100.0
    maximum: 100.0
steps:
  - op: move
    axis: "${pump_axis}"
    by: "${travel}"
```

Supported parameter types are `number`, `integer`, `string`, and `boolean`. A missing `default` makes the parameter required at preview/run time. Numeric parameters may have `minimum` and `maximum`. References are substitutions, not string templates: `"${travel}"` is valid, while `"move_${travel}"` is not evaluated.

## Primitive set

Additional executable operations (all examples remain drafts until commissioned):

| Operation | Required fields | Meaning |
|---|---|---|
| `pump` | name, volume_ul, flow_ul_min | Calibrated fluid movement; direction dispense/aspirate |
| `pump_multi` | pumps: mapping from pump name to volume_ul / flow_ul_min / direction | ≥2 calibrated pumps; matching nominal durations |
| `motors` | enabled | Optional axes; release invalidates their home |
| `read_sensors` | optional `names`, `require_available`, `samples` (1–1000), `interval_s` (≥0.1) | M105 temperature / raw ADC reports mapped through analog_inputs; each sample is recorded separately |
| `seek` | axis, channel, by, feedrate | Verified G38.2 contact search; optional zero |
| `calibrate_valve` | axis, channel, search_distance, feedrate, backoff | Endpoint spans; repeats=3 |
| `test_reference` | axis, channel, by, feedrate, reference_feedrate, backoff, tolerance_pulses | Return-reference error; repeats=3 |

`move` also accepts units=axis/steps, speed_units=axis/min, axis/s or steps/s.
`move`, `move_multi` and `pump` accept acceleration in axis units/s²; it is scoped
to the movement and restored from the M503 M204 P/R/T report.
Preview exposes static execution_issues; full execution checks unsupported operations
and references before starting. Travel and current position are still checked at execution.

`seek`/calibration operations are disabled unless firmware.probe_target_verified,
verified_probe_axes and probe_channel describe an actually bench-verified mapping.
These config fields do not modify firmware pins. Home-direction convention also applies
to zero=true. After a raw command, motor release, Stop or uncertain motion, positions
may need re-homing. Stop leaves the queue faulted until application restart.

Practical examples are shipped in `config/procedures/` as drafts.
Hardware caveats: [COMMISSIONING.md](COMMISSIONING.md).

### `move`

```yaml
- op: move
  axis: X           # Marlin axis letter (see device_map.yaml)
  to: 25.0          # absolute target (one of `to` / `by`, not both)
  by: 5.0           # OR relative move
  feedrate: 400.0   # optional; defaults to axis.feedrate_default
```

Normal moves require a valid axis reference. X/Y physical boundaries are provided by the calibrated endstops, not by a host-side guessed range.

### `move_multi` (coordinated movement)

```yaml
- op: move_multi
  axes: { X: 10.0, Y: 20.0 }
  feedrate: 1200.0
  relative: false
```

Executes one coordinated G1. Choose feedrate OR duration_s (nominal constant-speed duration,
excluding acceleration/deceleration). Axes finish together; this is not independent planners.
Matching axis units, homed axes, component speed limits and non-shared endstop inputs are required.

### `home`

```yaml
- op: home
  axes: [E0]        # omit `axes` to home all
```

### `dwell`

```yaml
- op: dwell
  seconds: 2.5
```

Server-side timer (not Marlin's `G4`) — so abort wakes it up cleanly.

### `set_param`

```yaml
- op: set_param
  name: motion.feedrate_cap
  value: 1500
```

Reserved operation. It can be stored and previewed, but the runner currently refuses to execute it.

### `set_valve`

```yaml
- op: set_valve
  name: sample_valve   # must match a `valves[*].name` in device_map
  position: A          # or B
```

Calls the shared-endstop ValveSubsystem and waits for supervised completion.
Requires commissioned A/B and a current Home reference. Unexpected endstop
activation stops the procedure. Use `op: home_valve` with the same `name` to
reference one valve first. Legacy two-boundary `calibrate_valve` is blocked for
valve motors. See [VALVES.md](VALVES.md) for single-switch commissioning.

### `wait_pressure`

```yaml
- op: wait_pressure
  cmp: ">"             # one of <, >, between
  value: 50.0          # for < and >
  # for between:
  # min: 30.0
  # max: 60.0
  timeout: 10.0
```

Block until the configured pressure source crosses the threshold or the timeout fires. Phase 3.

### `log`

```yaml
- op: log
  message: "step complete"
```

Appended to the audit JSONL and broadcast on the WS log channel.

### `checkpoint`

```yaml
- op: checkpoint
  name: after_prime
```

Anchor visible in telemetry and logs. It doesn't affect motion.

### `call`

Reuse another procedure as one logical step:

```yaml
- op: call
  procedure: wash_pump
  parameters:
    travel: 25.0
    feedrate: "${wash_feedrate}"
```

Child parameters may be constants or references to parameters of the parent procedure. Before preview or execution, FlowEngine recursively resolves every call into primitive steps. Preview returns both the flat step list and `step_paths`, for example `analysis step 4 → wash_pump step 2`.

Circular calls such as `A → B → A` are rejected, and nesting is limited to eight procedures. A complete run also rejects a draft anywhere in the call tree. During commissioning, **Run only this step** on a `call` deliberately runs the referenced procedure as one nested block, including a draft child, after confirmation.

The shipped `composite_wash_example` demonstrates a parent procedure passing its parameters into the reusable `wash_user` draft.

## Lint

Loading is two-step:

1. **Parse:** YAML → pydantic discriminated union on `op`. Unknown ops, missing fields, or wrong types fail here.
2. **Lint:** check that referenced axes / valves / pumps exist in the active `device_map.yaml`.

The Procedures page lists shipped procedures and saved user procedures. Files that fail schema validation are shown with the reason. Controller-dependent checks still occur when a step is executed: for example an unknown valve or an unreferenced axis is refused.

You can also lint from the CLI:

```bash
python -c "from flowengine.loaders import load_device_map, list_procedures; \
           from flowengine.procedures import load_and_lint; \
           dm = load_device_map(); \
           [load_and_lint(p, dm) for p in list_procedures()]"
```

## Style

- One file per procedure. Composability is "operator runs procedure A then procedure B," not include directives.
- Keep names snake_case. They become URL segments (`/api/procedures/<name>/run`).
- Prefer absolute `to:` over relative `by:` when the move ends at a known position (e.g., parking the autosampler). Use `by:` only for relative-feed operations like priming.
- `log` steps at start and end of long procedures — the audit log will thank you when something goes wrong at 3 AM.
- Don't over-comment the YAML. Names should carry the meaning.

## Anti-patterns

- "Just one little `if`." — Write two procedures, let the operator choose.
- "Loop this 5 times." — Five lines. Verbose is auditable.
- "Embedded math (`feedrate: 100 * 2`)." — Compute once, store the result.
- Keep reusable operations such as pump washing in a separate procedure and compose them with `call`; do not copy their primitive steps into every parent.
