const PAGE_SIZE = 5;
const MAX_REPEATS = 1000;
const STEP_PATH = /^([1-9]\d*)(\..+)$/;
const PARALLEL_PATH = /^([1-9]\d*)\.steps\.([1-9]\d*)(\..+)$/;
const PARAMETER = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const KEY = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
const STRUCTURE = new Set(["op", "title", "procedure", "times", "steps", "ramps", "overrides", "source_revision"]);
const INTEGER = new Set(["samples", "repeats", "direction"]);
const FIELD_LABELS = {
  seconds: "Время, с", duration_s: "Время, с", feedrate: "Скорость", acceleration: "Ускорение",
  axis_feedrates: "Скорость", to: "Координата", by: "Смещение", volume_ul: "Объём, мкл",
  flow_ul_min: "Расход, мкл/мин", position: "Положение", positions: "Положение", direction: "Направление",
  timeout: "Таймаут, с", samples: "Число измерений", interval_s: "Интервал, с",
  name: "Имя", axis: "Ось", channel: "Вход", message: "Сообщение", enabled: "Удержание",
  tolerance_pulses: "Допуск, STEP", value: "Значение", parameters: "Параметр",
};
const formatNumber = new Intl.NumberFormat("ru", { maximumFractionDigits: 9 });

function remapMatrixPaths(loop, pathFor) {
  const remap = entries => Object.fromEntries(Object.entries(entries).map(([path, value]) => [pathFor(path), value]));
  return {
    overrides: Object.fromEntries(Object.entries(loop.overrides || {}).map(([iteration, entries]) => [iteration, remap(entries)])),
    ramps: remap(loop.ramps || {}),
  };
}

function stepIndexes(steps) {
  return new Map(steps.map((step, index) => [step, index + 1]));
}

function requiredIndex(indexes, steps, previousIndex, path) {
  const index = indexes.get(steps[Number(previousIndex) - 1]);
  if (!index) throw new Error(`Поле ${path} используется в параметрах цикла. Сначала уберите его настройки по повторам.`);
  return index;
}

export function remapRepeatMatrixPaths(loop, previousSteps, nextSteps = loop.steps) {
  const indexes = stepIndexes(nextSteps);
  return remapMatrixPaths(loop, path => {
    const [, previousIndex, field] = STEP_PATH.exec(path) || [];
    return `${requiredIndex(indexes, previousSteps, previousIndex, path)}${field}`;
  });
}

export function remapParallelMatrixPaths(loop, group, previousSteps, nextSteps = group.steps) {
  const groupIndex = loop.steps.indexOf(group) + 1;
  const indexes = stepIndexes(nextSteps);
  return remapMatrixPaths(loop, path => {
    const match = PARALLEL_PATH.exec(path);
    if (!match || Number(match[1]) !== groupIndex) return path;
    const [, , previousIndex, field] = match;
    const index = requiredIndex(indexes, previousSteps, previousIndex, path);
    return `${groupIndex}.steps.${index}${field}`;
  });
}

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function option(value, text) {
  const item = node("option", text);
  item.value = value;
  return item;
}

function button(text, handler) {
  const control = node("button", text);
  control.type = "button";
  control.addEventListener("click", handler);
  return control;
}

function label(text, control) {
  const wrapper = node("label", text);
  wrapper.append(control);
  return wrapper;
}

function numericInput({ min, max, step = "any" } = {}) {
  const input = node("input");
  input.type = "number";
  input.step = step;
  if (min !== undefined) input.min = String(min);
  if (max !== undefined) input.max = String(max);
  return input;
}

function numericValue(input) {
  return input.value !== "" && input.validity.valid && Number.isFinite(input.valueAsNumber)
    ? input.valueAsNumber : undefined;
}

function resolve(value, parameters) {
  const reference = typeof value === "string" && PARAMETER.exec(value);
  return reference && Object.hasOwn(parameters, reference[1]) ? parameters[reference[1]] : value;
}

function humanValue(value) {
  if (typeof value === "number") return formatNumber.format(value);
  if (typeof value === "boolean") return value ? "Да" : "Нет";
  return value == null ? "—" : String(value);
}

function repeatFields(step, parameters, describeStep, unitForField) {
  const fields = [];
  function visit(value, parts, prefix, caption, owner) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const [key, child] of Object.entries(value)) {
        if (KEY.test(key)) visit(child, [...parts, key], prefix, caption, owner);
      }
      return;
    }
    if (value == null || Array.isArray(value)) return;
    const effective = resolve(value, parameters);
    const unresolved = typeof effective === "string" && PARAMETER.test(effective);
    const type = unresolved && !["position", "positions", "message", "name", "channel", "axis"].includes(parts[0])
      ? "number" : typeof effective;
    if (!["number", "string", "boolean"].includes(type)) return;
    const field = parts.at(-1);
    const numericLiteral = field === "direction" && type === "number";
    const title = [...parts].reverse().map(key => FIELD_LABELS[key] || key).join(" · ");
    const unit = unitForField(owner, parts, parameters);
    fields.push({ path: [prefix, ...parts].join("."), title, axisLabel: unit ? title + ", " + unit : title, caption, base: effective, type,
      integer: INTEGER.has(field), numericLiteral });
  }
  function visitStep(child, prefix, caption) {
    for (const [key, value] of Object.entries(child)) {
      if (KEY.test(key) && !STRUCTURE.has(key)) visit(value, [key], prefix, caption, child);
    }
  }
  (step.steps || []).forEach((child, index) => {
    if (child.op === "repeat_inline") return;
    const number = index + 1;
    visitStep(child, String(number), `${number} · ${child.title || describeStep(child) || child.op}`);
    if (child.op !== "parallel") return;
    (child.steps || []).forEach((branch, branchIndex) => {
      const branchNumber = branchIndex + 1;
      const device = branch.axis || branch.name;
      const name = branch.title || describeStep(branch) || branch.op;
      visitStep(branch, `${number}.steps.${branchNumber}`, `${number}.${branchNumber} · ${name}${device ? ` · ${device}` : ""}`);
    });
  });
  return fields;
}

const sourceNames = { step: "Из шага", ramp: "По правилу", override: "Вручную" };
const graphModes = { points: "Точки", law: "Закон", curve: "Кривая" };
const laws = {
  increment: "Числовой шаг", linear: "Линия от начала к концу", ease_in: "Плавный старт",
  ease_out: "Плавное завершение", ease_in_out: "Плавный старт и завершение",
};
const interpolations = { linear: "Линейная", smooth: "Плавная", step: "Ступенчатая" };

function progress(fraction, shape) {
  if (shape === "ease_in") return fraction * fraction;
  if (shape === "ease_out") return fraction * (2 - fraction);
  if (shape === "ease_in_out" || shape === "smooth") return fraction * fraction * (3 - 2 * fraction);
  return fraction;
}

function interpolate(start, end, ratio) {
  if (start === end || ratio === 0) return start;
  if (ratio === 1) return end;
  if ((start < 0) === (end < 0)) return start + (end - start) * ratio;
  return start * (1 - ratio) + end * ratio;
}

function ruleValue(rule, iteration, count) {
  if (rule.kind === "law") {
    const fraction = count === 1 ? 0 : (iteration - 1) / (count - 1);
    return interpolate(rule.start, rule.end, progress(fraction, rule.law));
  }
  if (rule.kind === "curve") {
    const points = rule.points;
    if (iteration <= points[0].repeat) return points[0].value;
    if (iteration >= points.at(-1).repeat) return points.at(-1).value;
    let left = 0;
    let right = points.length - 1;
    while (right - left > 1) {
      const middle = (left + right) >> 1;
      if (points[middle].repeat <= iteration) left = middle;
      else right = middle;
    }
    const start = points[left];
    const end = points[right];
    if (rule.interpolation === "step") return start.value;
    const fraction = (iteration - start.repeat) / (end.repeat - start.repeat);
    return interpolate(start.value, end.value, progress(fraction, rule.interpolation));
  }
  return rule.start + rule.increment * (iteration - 1);
}

function inheritedValue(step, iteration, field, count, rule = step.ramps?.[field.path]) {
  if (rule) return { value: ruleValue(rule, iteration, count), source: "ramp" };
  return { value: field.base, source: "step" };
}

function effectiveValue(step, iteration, field, count, rule) {
  const overrides = step.overrides?.[iteration];
  if (overrides && Object.hasOwn(overrides, field.path)) return { value: overrides[field.path], source: "override" };
  return inheritedValue(step, iteration, field, count, rule);
}

function updateOverride(step, iteration, path, value) {
  const entries = { ...step.overrides?.[iteration] };
  const overrides = { ...step.overrides };
  if (value === undefined) delete entries[path];
  else entries[path] = value;
  if (Object.keys(entries).length) overrides[iteration] = entries;
  else delete overrides[iteration];
  step.overrides = overrides;
}

function editCell(field, commit, row) {
  const isChoice = field.type === "boolean" || field.numericLiteral;
  const control = isChoice ? node("select") : field.type === "number"
    ? numericInput({ step: field.integer ? "1" : "any" }) : node("input");
  const options = field.type === "boolean" ? [true, false] : [1, -1];
  const inherit = isChoice ? option("", "") : null;
  if (isChoice) {
    control.append(inherit);
    options.forEach(value => control.append(option(String(value), humanValue(value))));
  } else if (field.type === "string") control.type = "text";
  control.setAttribute("aria-label", `Повтор ${row}, ${field.title}, ${field.caption}`);
  let visibleValue = "";
  control.addEventListener("change", () => {
    if (control.value === "") {
      if (!commit(undefined)) control.value = visibleValue;
      return;
    }
    const value = isChoice ? options.find(item => String(item) === control.value)
      : field.type === "number" ? numericValue(control) : control.value;
    if (value === undefined || !commit(value)) control.value = visibleValue;
  });
  control.addEventListener("keydown", event => {
    if (event.key === "Enter") { event.preventDefault(); control.blur(); }
  });
  return {
    control,
    refresh(effective, fallback) {
      visibleValue = effective.source === "override" ? String(effective.value) : "";
      if (inherit) inherit.textContent = `${sourceNames[fallback.source]} · ${humanValue(fallback.value)}`;
      else control.placeholder = humanValue(fallback.value);
      control.value = visibleValue;
    },
  };
}

export function renderRepeatMatrix(container, step, {
  onChange = () => {}, onClose = () => { container.hidden = true; },
  describeStep = item => item.op, unitForField = () => "", parameters = {}, isLocked = () => false,
} = {}) {
  container.replaceChildren();
  container.classList.add("repeat-matrix");
  container.hidden = false;
  const header = node("div", undefined, "repeat-matrix-toolbar");
  header.append(node("h3", "Параметры по повторам"), button("К настройкам цикла", onClose));
  container.append(header);

  const count = resolve(step.times, parameters);
  const fields = repeatFields(step, parameters, describeStep, unitForField);
  if (!Number.isInteger(count) || count < 1 || count > MAX_REPEATS) {
    container.append(node("p", "Укажите число повторов от 1 до 1000 в цикле или параметрах запуска."));
    return;
  }
  if (!fields.length) {
    container.append(node("p", "Добавьте в цикл шаг со значениями, которые можно менять по повторам."));
    return;
  }

  const configured = fields.filter(field => Object.hasOwn(step.ramps || {}, field.path) ||
    Object.values(step.overrides || {}).some(values => Object.hasOwn(values, field.path)));
  const suitable = field => field.type === "number" && !field.numericLiteral;
  const initial = configured[0] || fields.find(suitable) || fields[0];
  const columns = new Set([initial.path, ...configured.map(field => field.path)]);
  const columnChecks = new Map();
  let first = 1;
  let selected = 1;
  const status = node("p", undefined, "repeat-matrix-status");
  status.setAttribute("role", "status");

  const fieldsDetails = node("details", undefined, "repeat-matrix-columns");
  fieldsDetails.append(node("summary", "Столбцы матрицы"));
  for (const field of fields) {
    const check = node("input");
    check.type = "checkbox";
    check.checked = columns.has(field.path);
    check.addEventListener("change", () => {
      if (check.checked) columns.add(field.path);
      else if (columns.size > 1) columns.delete(field.path);
      else check.checked = true;
      renderTable();
    });
    columnChecks.set(field.path, check);
    fieldsDetails.append(label(`${field.title} · ${field.caption}`, check));
  }

  const goto = numericInput({ min: 1, max: count, step: "1" });
  goto.value = "1";
  const prev = button("Назад", () => gotoPage(first - PAGE_SIZE));
  const next = button("Дальше", () => gotoPage(first + PAGE_SIZE));
  const range = node("span", undefined, "repeat-matrix-range");
  const controls = node("div", undefined, "repeat-matrix-toolbar");
  controls.append(label("К повтору", goto), button("Перейти", () => {
    const value = numericValue(goto);
    if (value !== undefined) pickRepeat(value);
  }), prev, next, range);
  goto.addEventListener("keydown", event => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    const value = numericValue(goto);
    if (value !== undefined) pickRepeat(value);
  });

  const table = node("table", undefined, "repeat-matrix-table");
  table.setAttribute("aria-label", "Значения выбранных параметров по повторам");
  const scroll = node("div", undefined, "repeat-matrix-scroll");
  scroll.append(table);
  const graph = buildGraph();
  const matrix = node("section", undefined, "repeat-table-view");
  matrix.append(fieldsDetails, controls, scroll);
  const views = node("div", undefined, "repeat-view-switch");
  views.setAttribute("role", "group");
  views.setAttribute("aria-label", "Вид параметров по повторам");
  const tableView = button("Матрица", () => switchView(false));
  const graphView = button("График", () => switchView(true));
  views.append(tableView, graphView);
  views.hidden = graph.panel.hidden;
  container.append(views, matrix, graph.panel, status);
  function switchView(chart) {
    matrix.hidden = chart;
    graph.panel.hidden = !chart;
    tableView.setAttribute("aria-pressed", String(!chart));
    graphView.setAttribute("aria-pressed", String(chart));
    if (chart) graph.refresh();
  }
  switchView(false);
  renderTable();
  graph.refresh();

  function change(action) {
    if (isLocked()) { status.textContent = "Сценарий выполняется. Дождитесь остановки перед правкой."; return false; }
    action();
    status.textContent = "Изменения внесены в черновик процедуры.";
    onChange();
    return true;
  }

  function pickRepeat(iteration) {
    selected = iteration;
    first = Math.floor((iteration - 1) / PAGE_SIZE) * PAGE_SIZE + 1;
    goto.value = String(iteration);
    renderTable();
    graph.refresh();
  }

  function gotoPage(page) { pickRepeat(Math.max(1, Math.min(count, page))); }

  function setOverride(iteration, field, value, redrawGraph = true, redrawTable = true) {
    if (!change(() => updateOverride(step, iteration, field.path, value))) return false;
    if (redrawTable) renderTable();
    if (redrawGraph) graph.refresh();
    return true;
  }

  function renderTable() {
    const visible = fields.filter(field => columns.has(field.path));
    const last = Math.min(count, first + PAGE_SIZE - 1);
    range.textContent = `${first}–${last} из ${count}`;
    prev.disabled = first === 1;
    next.disabled = last === count;
    table.replaceChildren();
    const heading = table.createTHead().insertRow();
    const iterationHead = node("th", "Повтор");
    iterationHead.scope = "col";
    heading.append(iterationHead);
    for (const field of visible) {
      const th = node("th", field.title);
      th.scope = "col";
      th.append(node("small", field.caption));
      heading.append(th);
    }
    const rows = table.createTBody();
    for (let iteration = first; iteration <= last; iteration += 1) {
      const row = rows.insertRow();
      const rowLabel = node("th");
      rowLabel.scope = "row";
      const pick = button(String(iteration), () => pickRepeat(iteration));
      pick.setAttribute("aria-pressed", String(iteration === selected));
      rowLabel.append(pick);
      row.append(rowLabel);
      for (const field of visible) {
        const cell = row.insertCell();
        const source = node("small", undefined, "repeat-matrix-value-source");
        const input = editCell(field, commit, iteration);
        const reset = button("Сбросить", () => commit(undefined));
        reset.setAttribute("aria-label", `Сбросить ${field.title}, повтор ${iteration}`);
        cell.append(input.control, source, reset);
        refresh();

        function refresh() {
          const effective = effectiveValue(step, iteration, field, count);
          cell.dataset.source = effective.source;
          source.textContent = `${sourceNames[effective.source]} · ${humanValue(effective.value)}`;
          reset.hidden = effective.source !== "override";
          input.refresh(effective, inheritedValue(step, iteration, field, count));
        }

        function commit(value) {
          if (!setOverride(iteration, field, value, true, false)) return false;
          refresh();
          return true;
        }
      }
    }
  }

  function buildGraph() {
    const panel = node("section", undefined, "repeat-matrix-graph");
    panel.setAttribute("aria-label", "График по повторам");
    const numeric = fields.filter(suitable);
    if (!numeric.length) {
      panel.hidden = true;
      return { panel, refresh() {} };
    }
    const select = node("select");
    for (const field of numeric) select.append(option(field.path, `${field.title} · ${field.caption}`));
    select.value = numeric.includes(initial) ? initial.path : numeric[0].path;

    const graphField = node("div", undefined, "repeat-matrix-toolbar");
    graphField.append(label("Параметр", select));
    const modes = new Map();
    const lawDrafts = new Map();
    const curveDrafts = new Map();
    const modeButtons = node("div", undefined, "repeat-matrix-toolbar repeat-matrix-modes");
    modeButtons.setAttribute("role", "group");
    modeButtons.setAttribute("aria-label", "Режим графика");
    for (const [mode, title] of Object.entries(graphModes)) {
      const control = button(title, () => { modes.set(select.value, mode); syncGraph(); });
      control.dataset.graphMode = mode;
      modeButtons.append(control);
    }

    const pointValue = numericInput();
    const resetPoint = button("Сбросить точку", () => {
      if (setOverride(selected, current(), undefined)) pointValue.focus();
    });
    const pointControls = controlsFor("points");
    pointControls.append(label("Значение повтора", pointValue), button("Применить точку", savePoint), resetPoint);

    const lawShape = node("select");
    for (const [value, title] of Object.entries(laws)) lawShape.append(option(value, title));
    const start = numericInput();
    const increment = numericInput();
    const end = numericInput();
    const incrementLabel = label("Изменение за повтор", increment);
    const endLabel = label("Конец", end);
    const lawControls = controlsFor("law");
    lawControls.append(label("Закон", lawShape), label("Начало", start), incrementLabel, endLabel,
      button("Применить закон", () => applyRule(draftLaw())));

    const keyframes = node("select");
    const keyValue = numericInput();
    const interpolation = node("select");
    for (const [value, title] of Object.entries(interpolations)) interpolation.append(option(value, title));
    const removeKey = button("Удалить ключ", () => { replaceKey(selected); keyValue.focus(); });
    const curveControls = controlsFor("curve");
    curveControls.classList.add("repeat-matrix-graph-keys");
    curveControls.append(label("Интерполяция", interpolation), label("Ключевые повторы", keyframes),
      label("Значение ключа", keyValue), button("Задать ключ", saveKey), removeKey,
      button("Применить кривую", () => applyRule(curveDraft())));

    const removeRule = button("Убрать сохранённое правило", () => {
      if (!change(() => {
        const ramps = { ...step.ramps };
        delete ramps[select.value];
        step.ramps = ramps;
      })) return;
      lawDrafts.delete(select.value);
      curveDrafts.delete(select.value);
      renderTable();
      syncGraph();
      modeButtons.querySelector('[aria-pressed="true"]')?.focus();
    });
    const plot = makePlot();
    const caption = node("p", undefined, "repeat-matrix-plot-caption");
    const legend = node("div", undefined, "repeat-plot-axis");
    legend.append(node("span", "Повтор 1"), node("span", "Повтор " + count));
    const chart = node("div", undefined, "repeat-chart");
    const yLabel = node("strong", undefined, "repeat-y-label");
    const plotArea = node("div", undefined, "repeat-plot-area");
    const ticks = node("div", undefined, "repeat-y-ticks");
    const tickLabels = [1, .5, 0].map(() => node("span"));
    ticks.append(...tickLabels);
    plotArea.append(ticks, plot.element, legend);
    chart.append(yLabel, plotArea, caption);
    const settings = node("div", undefined, "repeat-chart-settings");
    const iteration = numericInput({ min: 1, max: count, step: 1 });
    iteration.setAttribute("aria-label", "Выбранный повтор");
    iteration.addEventListener("change", () => {
      if (iteration.validity.valid && iteration.value) pickRepeat(iteration.valueAsNumber);
      iteration.value = String(selected);
    });
    settings.append(label("Повтор", iteration), modeButtons, pointControls, lawControls, curveControls, removeRule);
    panel.append(graphField, chart, settings);
    select.addEventListener("change", () => { showGraphColumn(); syncGraph(); });
    for (const control of [lawShape, start, increment, end]) {
      control.addEventListener(control === lawShape ? "change" : "input", updateLawDraft);
    }
    interpolation.addEventListener("change", () => { curveDraft().interpolation = interpolation.value; refresh(); });
    keyframes.addEventListener("change", () => pickRepeat(Number(keyframes.value)));
    keyValue.addEventListener("change", () => {
      if (curveDraft().points.some(point => point.repeat === selected)) saveKey();
    });
    for (const [input, apply] of [[pointValue, savePoint], [keyValue, saveKey]]) {
      input.addEventListener("keydown", event => { if (event.key === "Enter") { event.preventDefault(); apply(); } });
    }
    let activeDrag = null;

    function controlsFor(mode) {
      const controls = node("div", undefined, "repeat-matrix-toolbar repeat-matrix-graph-controls");
      controls.dataset.graphPanel = mode;
      return controls;
    }

    function current() { return numeric.find(field => field.path === select.value); }
    function savedRule() { return step.ramps?.[select.value]; }

    function currentMode() {
      return modes.get(select.value) || (savedRule()?.kind === "curve" ? "curve" : savedRule() ? "law" : "points");
    }

    function showGraphColumn() {
      if (columns.has(select.value)) return;
      columns.add(select.value);
      columnChecks.get(select.value).checked = true;
      renderTable();
    }

    function lawDraft() {
      if (!lawDrafts.has(select.value)) {
        const rule = savedRule();
        const firstValue = inheritedValue(step, 1, current(), count).value;
        const lastValue = inheritedValue(step, count, current(), count).value;
        lawDrafts.set(select.value, {
          shape: rule?.kind === "law" ? rule.law : rule && !rule.kind ? "increment" : "linear",
          start: Number.isFinite(firstValue) ? firstValue : "", increment: rule?.increment ?? 0,
          end: Number.isFinite(lastValue) ? lastValue : "",
        });
      }
      return lawDrafts.get(select.value);
    }

    function curveDraft() {
      if (!curveDrafts.has(select.value)) {
        const rule = savedRule();
        const points = rule?.kind === "curve" ? rule.points.map(point => ({ ...point }))
          : [...new Set([1, count])].map(repeat => ({ repeat, value: inheritedValue(step, repeat, current(), count).value }))
            .filter(point => Number.isFinite(point.value));
        curveDrafts.set(select.value, { kind: "curve", interpolation: rule?.interpolation || "linear", points });
      }
      return curveDrafts.get(select.value);
    }

    function draftLaw() {
      const draft = lawDraft();
      const required = draft.shape === "increment" ? [draft.start, draft.increment] : [draft.start, draft.end];
      if (!required.every(value => value !== "" && Number.isFinite(Number(value)))) return undefined;
      const [a, b] = required.map(Number);
      if (draft.shape === "increment") return { start: a, increment: b };
      return { kind: "law", law: draft.shape, start: a, end: b };
    }

    function toggleLawFields() {
      const isIncrement = lawShape.value === "increment";
      incrementLabel.hidden = !isIncrement;
      endLabel.hidden = isIncrement;
    }

    function updateLawDraft() {
      Object.assign(lawDraft(), { shape: lawShape.value, start: start.value, increment: increment.value, end: end.value });
      toggleLawFields();
      refresh();
    }

    function syncGraph() {
      const mode = currentMode();
      for (const control of modeButtons.children) control.setAttribute("aria-pressed", String(control.dataset.graphMode === mode));
      for (const controls of [pointControls, lawControls, curveControls]) controls.hidden = controls.dataset.graphPanel !== mode;
      for (const input of [pointValue, start, increment, end, keyValue]) input.step = current().integer ? "1" : "any";
      if (mode === "law") {
        const draft = lawDraft();
        lawShape.value = draft.shape;
        start.value = draft.start;
        increment.value = draft.increment;
        end.value = draft.end;
        toggleLawFields();
      }
      if (mode === "curve") interpolation.value = curveDraft().interpolation;
      removeRule.hidden = !savedRule();
      refresh();
    }

    function savePoint() {
      const value = numericValue(pointValue);
      if (value === undefined) { status.textContent = "Укажите числовое значение повтора."; return; }
      setOverride(selected, current(), value);
    }

    function saveKey() {
      const value = numericValue(keyValue);
      if (value === undefined) { status.textContent = "Укажите числовое значение ключа."; return; }
      replaceKey(selected, value);
    }

    function replaceKey(repeat, value) {
      if (isLocked()) return;
      const draft = curveDraft();
      draft.points = draft.points.filter(point => point.repeat !== repeat);
      if (value !== undefined) draft.points.push({ repeat, value });
      draft.points.sort((left, right) => left.repeat - right.repeat);
      refresh();
    }

    function applyRule(rule) {
      if (!rule || (rule.kind === "curve" && !rule.points.length)) {
        status.textContent = rule?.kind === "curve" ? "Задайте хотя бы один ключ." : "Укажите начало и конец или изменение за повтор.";
        return;
      }
      if (rule.kind === "curve" && rule.points.at(-1).repeat > count) {
        status.textContent = "Ключевой повтор выходит за пределы цикла.";
        return;
      }
      const field = current();
      for (let iteration = 1; iteration <= count; iteration += 1) {
        const effective = effectiveValue(step, iteration, field, count, rule).value;
        if (!Number.isFinite(ruleValue(rule, iteration, count)) || !Number.isFinite(effective)) {
          status.textContent = `Правило даёт недопустимое число на повторе ${iteration}.`;
          return;
        }
        if (field.integer && !Number.isSafeInteger(effective)) {
          status.textContent = `В этом поле нужно целое число. Проверьте значение для повтора ${iteration}.`;
          return;
        }
      }
      if (!change(() => {
        step.ramps = { ...step.ramps, [field.path]: structuredClone(rule) };
      })) return;
      renderTable();
      syncGraph();
    }

    function refresh() {
      iteration.value = String(selected);
      const field = current();
      const mode = currentMode();
      let rule = mode === "law" ? draftLaw() : mode === "curve" && curveDraft().points.length ? curveDraft() : savedRule();
      let keys = mode === "curve" ? curveDraft().points : [];
      if (mode === "curve" && activeDrag?.value !== undefined) {
        keys = [...keys.filter(point => point.repeat !== activeDrag.iteration), { repeat: activeDrag.iteration, value: activeDrag.value }];
        keys.sort((left, right) => left.repeat - right.repeat);
        rule = { ...curveDraft(), points: keys };
      }

      const values = Array.from({ length: count }, (_, index) => effectiveValue(step, index + 1, field, count, rule).value);
      const baseline = Array.from({ length: count }, (_, index) => inheritedValue(step, index + 1, field, count, rule).value);
      if (mode === "points" && activeDrag?.value !== undefined) values[activeDrag.iteration - 1] = activeDrag.value;
      const hasEdits = values.some((value, index) => value !== baseline[index]);
      const hasOverride = Object.hasOwn(step.overrides?.[selected] || {}, field.path);
      const hint = mode === "points" ? "Потяните точку или задайте значение." : "Изменения вступят в силу после применения.";
      const dashed = hasEdits ? " Пунктир показывает значения до отдельных правок." : "";
      plot.draw(values, hasEdits ? baseline : [], selected, activeDrag?.scale, keys, rule?.interpolation === "step");
      yLabel.textContent = "Y · " + field.axisLabel;
      plot.element.setAttribute("aria-label", field.axisLabel + " по повторам");
      const scale = plot.scale();
      tickLabels.forEach((tick, i) => {
        const value = scale && (scale.upper + (scale.lower - scale.upper) * i / 2) * scale.factor;
        tick.textContent = Number.isFinite(value) ? formatNumber.format(Number(value.toPrecision(5))) : "";
      });
      caption.textContent = `Повтор ${selected} · ${humanValue(values[selected - 1])}. ${hint}${dashed}`;
      resetPoint.disabled = !hasOverride;
      if (mode === "points" && document.activeElement !== pointValue) pointValue.value = values[selected - 1];
      if (mode === "curve" && !activeDrag) {
        const currentKey = keys.find(point => point.repeat === selected);
        keyframes.replaceChildren(option(String(selected), `Повтор ${selected}${currentKey ? " · ключ" : ""}`),
          ...keys.filter(point => point.repeat !== selected).map(point => option(String(point.repeat), `Повтор ${point.repeat} · ${humanValue(point.value)}`)));
        keyframes.value = String(selected);
        removeKey.disabled = !currentKey;
        if (document.activeElement !== keyValue) keyValue.value = currentKey?.value ?? baseline[selected - 1];
      }
    }

    plot.element.addEventListener("pointerdown", event => {
      if (event.button !== 0 || !event.isPrimary || isLocked()) return;
      const hit = plot.hit(event, count);
      if (!hit) return;
      pickRepeat(hit.iteration);
      if (currentMode() === "law") return;
      activeDrag = { iteration: hit.iteration, scale: plot.scale(), y: event.clientY, id: event.pointerId, mode: currentMode() };
      plot.element.setPointerCapture(event.pointerId);
    });
    plot.element.addEventListener("pointermove", event => {
      if (activeDrag?.id !== event.pointerId || (activeDrag.value === undefined && Math.abs(event.clientY - activeDrag.y) < 3)) return;
      const hit = plot.hit(event, count, activeDrag.scale);
      if (!hit) return;
      activeDrag.value = current().integer ? Math.round(hit.value) : Number(hit.value.toPrecision(6));
      refresh();
    });
    plot.element.addEventListener("pointerup", event => {
      if (activeDrag?.id !== event.pointerId) return;
      const { iteration, value, mode } = activeDrag;
      activeDrag = null;
      if (value !== undefined && mode === "curve") replaceKey(iteration, value);
      else if (value !== undefined) setOverride(iteration, current(), value, false);
      refresh();
    });
    plot.element.addEventListener("lostpointercapture", () => { activeDrag = null; refresh(); });
    syncGraph();
    return { panel, refresh };
  }
}

function makePlot() {
  const namespace = "http://www.w3.org/2000/svg";
  const svgNode = (tag, attributes) => {
    const element = document.createElementNS(namespace, tag);
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
    return element;
  };
  const element = svgNode("svg", { viewBox: "0 0 640 132", preserveAspectRatio: "none", role: "img",
    "aria-label": "Значения выбранного параметра по повторам. Для точного ввода используйте матрицу.",
    class: "repeat-matrix-plot" });
  const rail = svgNode("path", { d: "M12 12 H628 M12 66 H628 M12 120 H628", fill: "none", stroke: "var(--pc-border, var(--border, currentColor))",
    "vector-effect": "non-scaling-stroke" });
  const baseline = svgNode("path", { fill: "none", stroke: "var(--pc-muted, currentColor)", "stroke-dasharray": "5 3",
    "vector-effect": "non-scaling-stroke" });
  const accent = "var(--pc-accent, var(--accent, currentColor))";
  const line = svgNode("path", { fill: "none", stroke: accent, "stroke-width": "2",
    "vector-effect": "non-scaling-stroke" });
  const keys = svgNode("path", { fill: "var(--pc-field, var(--panel))", stroke: accent, "stroke-width": "1.5",
    "vector-effect": "non-scaling-stroke" });
  const marker = svgNode("circle", { r: "4", fill: accent });
  element.append(rail, baseline, line, keys, marker);
  let scale = null;

  function coordinate(value, index, length) {
    const x = length === 1 ? 320 : 12 + index * 616 / (length - 1);
    const y = scale && Number.isFinite(value)
      ? 120 - (value / scale.factor - scale.lower) * 108 / (scale.upper - scale.lower) : null;
    return [x, y];
  }

  function trace(values, stepped) {
    let penDown = false;
    return values.map((value, index) => {
      const [x, y] = coordinate(value, index, values.length);
      const command = y == null ? "" : stepped && penDown ? `H${x}V${y}` : `${penDown ? "L" : "M"}${x},${y}`;
      penDown = y != null;
      return command;
    }).join(" ");
  }

  return {
    element,
    scale: () => scale,
    draw(values, baseValues, selected, heldScale, keyframes, stepped) {
      const numbers = [...values, ...baseValues].filter(Number.isFinite);
      scale = null;
      if (numbers.length) {
        const factor = Math.max(1, ...numbers.map(Math.abs));
        const normalized = numbers.map(value => value / factor);
        const lower = Math.min(0, ...normalized);
        const upper = Math.max(0, ...normalized);
        const padding = (upper - lower || 1) * 0.1;
        scale = heldScale || { factor, lower: lower - padding, upper: upper + padding };
      }
      baseline.setAttribute("d", trace(baseValues, stepped));
      line.setAttribute("d", trace(values, stepped));
      keys.setAttribute("d", keyframes.map(({ repeat, value }) => {
        const [x, y] = coordinate(value, repeat - 1, values.length);
        return y == null ? "" : `M${x - 3},${y}a3,3 0 1 1 6,0a3,3 0 1 1 -6,0`;
      }).join(" "));
      const point = coordinate(values[selected - 1], selected - 1, values.length);
      marker.style.display = point[1] == null ? "none" : "";
      if (point[1] != null) {
        marker.setAttribute("cx", point[0]);
        marker.setAttribute("cy", point[1]);
      }
    },
    hit(event, count, range = scale) {
      if (!range) return null;
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      const x = ((event.clientX - rect.left) / rect.width * 640 - 12) / 616;
      const y = (120 - (event.clientY - rect.top) / rect.height * 132) / 108;
      const value = (range.lower + Math.min(1, Math.max(0, y)) * (range.upper - range.lower)) * range.factor;
      if (!Number.isFinite(value)) return null;
      return { iteration: 1 + Math.round(Math.min(1, Math.max(0, x)) * (count - 1)), value };
    },
  };
}
