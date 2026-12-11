import { api, request } from "../api.js?v=2";
import { renderRepeatMatrix, remapRepeatMatrixPaths, remapParallelMatrixPaths } from "./procedure-repeat-matrix.js?v=6";

import { createProcedureBoard } from "./procedure-board.js?v=4";

const board = createProcedureBoard(() => ({ name: savedName, steps: procedure.steps }));
const $ = id => document.getElementById(id);
const axes = () => hardware.device_map.axes;
const valves = () => hardware.device_map.valves;
const pumps = () => hardware.device_map.pumps || [];
const valveNames = { wash_valve: "Кран промывки", sheath_valve: "Кран обжимающей жидкости", sample_valve: "Кран сэмплера" };
const pumpNames = { sample_pump: "Насос суспензии", sheath_pump: "Насос обжимающей жидкости", wash_pump: "Насос промывки" };
const legacyParallel = new Set(["set_valves", "move_multi", "move_multi_for", "pump_multi"]);
const parallelActions = new Set(["set_valve", "move", "move_for", "pump"]);
const opNames = Object.fromEntries([...$("step-op").options].map(o => [o.value, o.textContent]));
for (const op of legacyParallel) opNames[op] = "Одновременно";
let hardware = { device_map: { axes: [], valves: [], pumps: [] } };
let knownProcedures = [];
let editing = null;
let insertion = null;
let editorReturn = null;
let editorDirty = false;
let busy = true;
let running = false;
let stopPending = false;
let activeStatus = {};
let procedure = emptyProcedure();
let savedText = "";
let savedName = null;
let drafts = [];
let moving = null;
let lastMove = null;
let stepSerial = 0;
let matrixLoad = 0;
let variableReturn = null;
let variableInput = null;
let variableFilter = null;
let variablePicker = null;
const stepKeys = new WeakMap();
const openGroups = new WeakSet();
const matrixButton = el("button", "Матрица и график");
matrixButton.type = "button";
matrixButton.className = "procedure-create";
const cycleVariables = el("button", "Переменные цикла");
cycleVariables.type = "button";
$("step-cycle-actions").append(matrixButton, cycleVariables);
const editorFeedback = el("p", "", "procedure-editor-feedback");
editorFeedback.setAttribute("role", "alert");
editorFeedback.hidden = true;
$("step-fields").after(editorFeedback);
const variableFeedback = el("p", "", "procedure-editor-feedback");
variableFeedback.setAttribute("role", "status");
variableFeedback.hidden = true;
$("procedure-variables-panel").append(variableFeedback);
const allVariables = el("button", "Все переменные");
allVariables.type = "button";
allVariables.hidden = true;
const variableEmpty = el("p", "", "hint");
$("procedure-variables-title").after(allVariables);
$("proc-parameter-fields").after(variableEmpty);

const pendingStep = () => editorDirty || drafts.length > 0;
const isRepeat = step => step?.op === "repeat" || step?.op === "repeat_inline";
const isGroup = step => step?.op === "repeat_inline" || step?.op === "parallel";
const hasRepeatSettings = step => Object.keys(step.overrides || {}).length > 0 || Object.keys(step.ramps || {}).length > 0;
const parameterName = value => typeof value === "string" && /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value)?.[1];
const ruQuantity = new Intl.PluralRules("ru");

function acceptsGroupAction(group, operation, replaced = null) {
  if (group?.op !== "parallel") return true;
  if (!parallelActions.has(operation)) return false;
  return (group.steps || []).every(step => step === replaced || (step.op === "set_valve") === (operation === "set_valve"));
}

function resolveParameter(value, parameters) {
  const name = parameterName(value);
  return name ? parameters[name] : value;
}

function repeatCount(step) {
  if (Number.isInteger(step.times)) return step.times;
  try { return resolveParameter(step.times, parseParameters()); }
  catch { return undefined; }
}

function repeatSummary(step) {
  const count = repeatCount(step);
  if (!Number.isInteger(count)) return "Число повторов задаётся при запуске";
  const endings = { one: "повтор", few: "повтора", many: "повторов" };
  return `${count} ${endings[ruQuantity.select(count)] || "повтора"}`;
}

function emptyProcedure() {
  return { name: "new_procedure", title: "", description: "", version: 1, draft: true, parameters: {}, steps: [] };
}

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function show(value, message) {
  $("proc-result").textContent = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  $("proc-feedback").replaceChildren(el("p", message || (typeof value === "string" ? value : "Готово.")));
}

function syncHeader() {
  procedure.name = $("proc-name").value.trim();
  procedure.title = $("proc-title").value.trim();
  procedure.description = $("proc-description").value.trim();
  procedure.draft = $("proc-draft").checked;
}

function syncEditor() {
  syncHeader();
  $("proc-detail").value = JSON.stringify(procedure, null, 2);
  const yamlLink = $("open-proc-yaml");
  yamlLink.hidden = procedure.name !== savedName;
  if (!yamlLink.hidden) yamlLink.href = `/config/editor?kind=procedures&name=${encodeURIComponent(savedName)}`;
  updateButtons();
}

function updateButtons() {
  for (const id of ["save-proc", "copy-proc", "new-proc", "preview-proc", "apply-json", "add-step", "create-step", "save-run-defaults", "add-parameter"]) $(id).disabled = busy || running;
  $("add-step").disabled = busy || running || !$("step-op").value;
  $("stage-step").disabled = $("add-step").disabled;
  if (!$("step-editor").hidden) $("cancel-step-edit").textContent = editorDirty ? "Отменить" : "Закрыть";
  const reason = busy ? "Подождите, выполняется загрузка или сохранение."
    : running ? "Сейчас выполняется процедура."
    : editorDirty ? "Завершите редактирование шага."
    : drafts.length ? "Разместите подготовленные шаги в процедуре."
    : !procedure.steps.length ? "Добавьте хотя бы один шаг."
    : hasStep(procedure.steps, step => step.op === "require_setup") ? "В процедуре остались шаги «Требуется настройка»."
    : hasStep(procedure.steps, step => step.op === "repeat_inline" && !step.steps?.length) ? "Добавьте шаги внутрь пустого цикла."
    : hasStep(procedure.steps, step => step.op === "parallel" && (step.steps?.length || 0) < 2) ? "В блоке «Одновременно» нужны хотя бы два действия."
    : "";
  $("run-proc").disabled = Boolean(reason);
  $("run-proc").textContent = $("proc-draft").checked ? "Проверить и запустить" : "Запустить процедуру";
  $("run-proc").title = reason || "Выполнить выбранную процедуру на аппарате";
  if ($("proc-launch-hint").textContent !== reason) $("proc-launch-hint").textContent = reason;
  $("abort-proc").disabled = !(running || busy) || stopPending;
  $("proc-park-after").disabled = busy || running;
  $("procedure-builder").classList.toggle("procedure-running", running);
  for (const area of ["proc-steps", "step-staging", "step-editor", "loop-matrix", "procedure-variables-panel"]) $(area).inert = busy || running;
  matrixButton.disabled = busy || running;
  cycleVariables.disabled = busy || running;
  $("open-procedure-variables").disabled = busy || running;
  $("create-parallel-block").disabled = busy || running;
  if ($("undo-step-placement")) $("undo-step-placement").disabled = busy || running;
  for (const button of $("proc-list").querySelectorAll("button")) {
    button.disabled = busy || running;
    button.setAttribute("aria-current", String(button.dataset.open === savedName));
  }
}

function describeStep(s, parameters = {}) {
  const display = value => {
    const name = parameterName(value);
    return name ? parameters[name] ?? procedure.parameters[name]?.default ?? name : value;
  };
  if (s.op === "parallel") {
    const count = s.steps?.length || 0;
    const endings = { one: "действие", few: "действия", many: "действий" };
    return count ? `${count} ${endings[ruQuantity.select(count)]}` : "";
  }
  if (s.op === "home_valve") return `${valveNames[s.name] || s.name}: HOME${s.only_if_needed ? " только при потере нуля" : " повторно"}, затем отход`;
  if (s.op === "set_valves") return Object.entries(s.positions).map(([name, position]) => `${valveNames[name] || name} → ${position}`).join(" · ");
  if (s.op === "set_valve") return `${valveNames[s.name] || display(s.name)} → ${display(s.position)}${s.feedrate != null ? " · " + display(s.feedrate) + " ед/мин" : ""}`;
  if (s.op === "home") return `${s.axes?.join(", ") || "все оси"}: HOME ${s.only_if_needed ? "только при потере нуля" : "повторно"}`;
  if (s.op === "move") return `${display(s.axis)}: ${s.to != null ? "в координату " + display(s.to) : "на " + display(s.by)} ${s.units === "steps" ? "шагов" : axisUnit(display(s.axis))}${s.duration_s != null ? " · " + display(s.duration_s) + " с" : s.feedrate != null ? " · " + display(s.feedrate) + " " + speedUnit(display(s.axis), s.speed_units) : ""}`;
  if (s.op === "move_for") return `${display(s.axis)} · ${display(s.seconds)} с · ${display(s.feedrate)} ${speedUnit(display(s.axis), s.speed_units)} · ${motionDirection(display(s.axis), s.direction)}`;
  if (s.op === "move_multi_for") return `Вместе ${s.seconds} с: ` + Object.entries(s.axes).map(([axis, move]) => `${axis}: ${motionDirection(axis, move.direction)}, ${move.feedrate} ${speedUnit(axis, move.speed_units)}`).join("; ");
  if (s.op === "move_multi") return `Совместно: ${Object.entries(s.axes).map(([a, n]) => `${a} → ${n}${s.axis_feedrates ? ", " + s.axis_feedrates[a] + " " + speedUnit(a) : ""}`).join("; ")}${s.relative ? " (смещения)" : ""}${s.duration_s != null ? "; номинальное время " + s.duration_s + " с" : s.feedrate != null ? "; общая скорость " + s.feedrate : ""}`;
  if (s.op === "pump") return `${pumpNames[s.name] || display(s.name)} · ${display(s.volume_ul)} мкл · ${display(s.flow_ul_min)} мкл/мин · ${s.direction === "aspirate" ? "забор" : "подача"}`;
  if (s.op === "pump_multi") return Object.entries(s.pumps).map(([name, d]) => `${pumpNames[name] || name}: ${d.volume_ul} мкл, ${d.flow_ul_min} мкл/мин${typeof d.volume_ul === "number" && typeof d.flow_ul_min === "number" ? ", номинально " + (60 * d.volume_ul / d.flow_ul_min).toFixed(2) + " с" : ""}`).join("; ");
  if (s.op === "dwell") return `${display(s.seconds)} с`;
  if (s.op === "log" || s.op === "require_setup") return s.message;
  if (s.op === "checkpoint") return s.name;
  if (s.op === "require_reference") return `Проверить нули: ${s.axes.join(", ")}`;
  if (isRepeat(s)) return repeatSummary(s);
  if (s.op === "call") return knownProcedures.find(item => item.name === s.procedure)?.title || s.procedure;
  if (s.op === "motors") return `${s.enabled ? "Удерживать" : "Отключить удержание, сбросить привязку"}: ${s.axes?.join(", ") || "все оси"}`;
  if (s.op === "read_sensors") return `${s.names?.join(", ") || "Все настроенные датчики"}: ${s.samples || 1} измерений${s.samples > 1 ? ", пауза " + s.interval_s + " с" : ""}${s.require_available ? "; отсутствие сигнала — ошибка" : ""}`;
  return JSON.stringify(s);
}

function stepKey(step) {
  if (!stepKeys.has(step)) stepKeys.set(step, String(++stepSerial));
  return stepKeys.get(step);
}

const stepName = step => step.title || opNames[step.op] || step.op;

function hasStep(steps, test) {
  return steps.some(step => test(step) || (isGroup(step) && hasStep(step.steps || [], test)));
}

function locateStep(key, list = procedure.steps, owner = null) {
  for (const [index, step] of list.entries()) {
    if (stepKey(step) === key) return { step, list, index, owner };
    if (isGroup(step)) {
      const nested = locateStep(key, step.steps || [], step);
      if (nested) return nested;
    }
  }
  return null;
}

function findStep(key) {
  return locateStep(key) || locateStep(key, drafts);
}

function stepButton(action, label, step, className) {
  const button = el("button", label, className);
  button.type = "button";
  button.dataset.action = action;
  button.dataset.key = stepKey(step);
  return button;
}

function dropSlot(owner, next, label) {
  const item = el("li", undefined, "procedure-drop-slot");
  item.hidden = true;
  item.dataset.dropOwner = owner ? stepKey(owner) : "root";
  item.dataset.dropBefore = next ? stepKey(next) : "";
  const button = el("button", label);
  button.type = "button";
  item.append(button);
  return item;
}

function branchAxis(step, parameters) {
  if (step.op === "set_valve") return valves().find(valve => valve.name === resolveParameter(step.name, parameters))?.axis;
  if (step.op === "pump") return pumps().find(pump => pump.name === resolveParameter(step.name, parameters))?.axis;
  return resolveParameter(step.axis, parameters);
}

function groupAdd(owner, className = "procedure-group-add") {
  const inside = owner.op === "parallel" ? "+ Добавить в блок" : "+ Добавить в цикл";
  return stepButton("add-inside", inside, owner, className);
}

function renderStepList(container, list, parameters, owner = null, staged = false) {
  container.replaceChildren();
  const stagingRoot = staged && !owner;
  if (!list.length && !staged && !owner) container.append(el("li", "Добавьте первый шаг или блок «Одновременно».", "empty-steps"));
  for (const [index, step] of list.entries()) {
    if (!stagingRoot) container.append(dropSlot(owner, step, `Перед «${stepName(step)}»${owner ? ` внутри «${stepName(owner)}»` : ""}`));
    const item = el("li", undefined, "procedure-step-row");
    item.dataset.operation = step.op;
    item.dataset.stepKey = stepKey(step);
    item.classList.toggle("needs-setup", step.op === "require_setup");
    item.classList.toggle("editing", step === editing);
    item.classList.toggle("procedure-draft-step", stagingRoot);
    item.classList.toggle("procedure-repeat-step", isRepeat(step));
    item.classList.toggle("procedure-parallel-step", step.op === "parallel");
    item.classList.toggle("procedure-group-lane", Boolean(owner));
    const body = el("div", undefined, "procedure-step-body");
    body.classList.toggle("procedure-group-head", isGroup(step));
    const edit = stepButton("edit", undefined, step, "procedure-step-select");
    edit.draggable = true;
    edit.setAttribute("aria-pressed", String(step === editing));
    const axis = owner?.op === "parallel" && branchAxis(step, parameters);
    const counter = el("span", axis || (stagingRoot || owner?.op === "parallel" ? "•" : String(index + 1).padStart(2, "0")), "procedure-step-ordinal");
    if (axis) counter.setAttribute("aria-label", `Ось ${axis}`);
    else counter.setAttribute("aria-hidden", "true");
    let title = stepName(step);
    let detail = describeStep(step, parameters);
    if (step.op === "set_valve") {
      const name = resolveParameter(step.name, parameters) ?? step.name;
      const valve = valveNames[name] || name;
      title = step.title || valve;
      const target = resolveParameter(step.position, parameters) ?? step.position;
      detail = (step.title ? valve + " · " : "") + "Положение " + target;
      if (step.feedrate != null) detail += " · " + (resolveParameter(step.feedrate, parameters) ?? step.feedrate) + " ед/мин";
    }
    const nodeAxis = branchAxis(step, parameters);
    if (nodeAxis) item.dataset.axis = nodeAxis;
    const caption = el("span", detail, "step-description");
    if (isGroup(step)) caption.classList.add("procedure-group-kind");
    edit.append(counter, el("strong", title), caption);
    body.append(edit);
    if (isGroup(step)) {
      const addHere = groupAdd(step);
      addHere.classList.add("procedure-group-header-add");
      addHere.hidden = true;
      body.append(addHere);
      const fold = stepButton("fold", "", step, "procedure-fold");
      fold.setAttribute("aria-controls", `procedure-group-${stepKey(step)}`);
      body.append(fold);
    }
    if (isRepeat(step) && !staged) body.append(stepButton("cycle", "Настройки цикла", step, "procedure-cycle-link"));
    if (stagingRoot) body.append(stepButton("place-root", "В процедуру", step, "procedure-stage-place"));
    const menu = el("details", undefined, "procedure-step-menu");
    const summary = el("summary", "⋯");
    summary.setAttribute("aria-label", `Действия · ${stepName(step)}`);
    const actions = el("div", undefined, "procedure-step-actions");
    if (!stagingRoot) {
      if (index === 0) actions.append(stepButton("add-before", "Добавить перед", step));
      actions.append(stepButton("add-after", "Добавить после", step));
      if (isGroup(step)) actions.append(stepButton("add-inside", "Добавить внутрь", step));
    }
    actions.append(stepButton("move", "Выбрать место", step), stepButton("copy", "Создать копию шага", step));
    if (!stagingRoot && owner?.op !== "parallel" && parallelActions.has(step.op)
        && acceptsGroupAction({ op: "parallel", steps: [step] }, list[index + 1]?.op)) {
      actions.append(stepButton("group-next", "Одновременно со следующим", step));
    }
    if (!staged && !owner && !["require_setup", "repeat_inline"].includes(step.op)) actions.append(stepButton("run", "Выполнить этот шаг", step));
    actions.append(stepButton("remove", "Удалить шаг", step));
    menu.append(summary, actions);
    body.append(menu);
    item.append(body);
    if (isGroup(step)) {
      const children = el("ol", undefined, "procedure-step-children procedure-group-content");
      children.id = `procedure-group-${stepKey(step)}`;
      children.setAttribute("aria-label", `Шаги внутри «${stepName(step)}»`);
      renderStepList(children, step.steps || [], parameters, step, staged);
      item.append(children);
    }
    container.append(item);
  }
  if (!stagingRoot) container.append(dropSlot(owner, null, owner ? `Внутрь «${stepName(owner)}»` : "В конец процедуры"));
  if (owner) {
    const tail = el("li", undefined, list.length ? "procedure-group-tail" : "procedure-group-empty");
    if (!list.length) {
      const hint = owner.op === "parallel" ? "Добавьте два действия для совместного движения." : "Добавьте шаги, которые будут повторяться.";
      tail.append(el("span", hint));
    }
    tail.append(groupAdd(owner));
    container.append(tail);
  }
}

function renderSteps() {
  let parameters = {};
  try { parameters = parseParameters(); } catch (_) { }
  renderStepList($("proc-steps"), procedure.steps, parameters);
  renderStepList($("draft-steps"), drafts, parameters, null, true);
  $("step-staging").hidden = !drafts.length;
  syncGroupVisibility();
  syncEditor();
}

function syncGroupVisibility() {
  const mode = $("procedure-layout-mode").value;
  const tree = mode !== "compact";
  board.show(mode === "canvas");
  $("proc-steps").classList.toggle("procedure-outline-tree", tree);
  for (const button of $("step-tree").querySelectorAll('[data-action="fold"]')) {
    const group = findStep(button.dataset.key)?.step;
    if (!group) continue;
    const expanded = Boolean(moving) || tree || !group.steps?.length || openGroups.has(group);
    $(button.getAttribute("aria-controls")).hidden = !expanded;
    button.parentElement.querySelector(".procedure-group-header-add").hidden = expanded;
    button.hidden = tree || !group.steps?.length;
    button.textContent = expanded ? "▾" : "▸";
    button.setAttribute("aria-expanded", String(expanded));
    button.setAttribute("aria-label", `${expanded ? "Свернуть" : "Раскрыть"} «${stepName(group)}»`);
  }
}

function closeMatrix() {
  matrixLoad += 1;
  $("loop-matrix").hidden = true;
  $("loop-matrix").replaceChildren();
}

function resetStepEditor() {
  closeVariablePicker();
  editing = null;
  insertion = null;
  editorReturn = null;
  editorDirty = false;
  $("step-editor").hidden = true;
  $("step-window").hidePopover();
  $("step-insertion-context").hidden = true;
  $("step-cycle-actions").hidden = true;
  $("create-step").setAttribute("aria-expanded", "false");
  closeMatrix();
}

function showEditorFeedback(message = "") {
  editorFeedback.textContent = message;
  editorFeedback.hidden = !message;
}

function firstStepField() {
  return [...$("step-fields").querySelectorAll("input:not([type='hidden']):not([disabled]), select:not([disabled]), textarea:not([disabled])")].find(field => !field.closest("[hidden], details:not([open])") && field.getClientRects().length)
    || $("step-editor").querySelector("#step-editor-advanced summary");
}

function updateStepSelection() {
  for (const row of $("step-tree").querySelectorAll("[data-step-key]")) {
    const selected = Boolean(editing && row.dataset.stepKey === stepKey(editing));
    row.classList.toggle("editing", selected);
    row.querySelector(":scope > .procedure-step-body .procedure-step-select")?.setAttribute("aria-pressed", String(selected));
  }
  syncGroupVisibility();
  syncEditor();
}

function openStepEditor(step = null, target = null, focusReturn = step ? { step, action: "edit" } : null) {
  if (editorDirty && (editing !== step || !step)) { showEditorFeedback("Сначала примените или отмените текущее изменение шага."); return; }
  if (editorDirty) return;
  closeMatrix();
  editing = step;
  insertion = step ? null : target || { owner: null };
  editorReturn = focusReturn;
  if (insertion?.owner) openGroups.add(insertion.owner);
  showEditorFeedback();
  const cycle = isRepeat(step);
  $("step-title").value = step?.title || "";
  const operation = $("step-op");
  operation.querySelector("[data-legacy-op]")?.remove();
  if (legacyParallel.has(step?.op)) {
    const option = el("option", "Одновременно · сохранённый формат");
    option.value = step.op;
    option.dataset.legacyOp = "";
    operation.append(option);
  }
  const owner = step ? findStep(stepKey(step))?.owner : insertion?.owner;
  for (const option of operation.options) option.hidden = Boolean(option.value && option.value !== step?.op && !acceptsGroupAction(owner, option.value, step));
  for (const group of operation.querySelectorAll("optgroup")) group.hidden = [...group.children].every(option => option.hidden);
  operation.disabled = Boolean((isGroup(step) && step.steps?.length) || (cycle && hasRepeatSettings(step)));
  operation.value = step?.op || "";
  if (isGroup(step)) openGroups.add(step);
  $("step-builder-title").textContent = cycle ? "Настройки цикла" : step ? stepName(step) : owner?.op === "parallel" ? "Добавить в блок" : "Добавить шаг";
  $("add-step").textContent = step ? "Применить" : "Добавить";
  $("cancel-step-edit").textContent = "Закрыть";
  $("cancel-step-edit").hidden = false;
  const advanced = $("step-editor-advanced");
  advanced.open = false;
  if (step) advanced.querySelector(".step-fields").append($("step-op-field"));
  else $("step-operation").append($("step-op-field"));
  $("step-operation").hidden = Boolean(step);
  $("stage-step").hidden = Boolean(step);
  const context = $("step-insertion-context");
  const anchor = insertion?.before || insertion?.after;
  context.textContent = anchor ? `${insertion.before ? "Перед" : "После"} «${stepName(anchor)}»`
    : insertion?.owner ? `Внутри «${stepName(insertion.owner)}»` : "В конец процедуры";
  context.hidden = !insertion;
  $("step-cycle-actions").hidden = !cycle;
  matrixButton.hidden = step?.op === "repeat_inline" && !step.steps?.length;
  renderStepFields(step || {});
  $("step-editor").hidden = false;
  $("step-window").showPopover();
  $("create-step").setAttribute("aria-expanded", "true");
  if (insertion?.owner && !document.getElementById(`procedure-group-${stepKey(insertion.owner)}`)) renderSteps();
  else updateStepSelection();
  const first = cycle ? $("step-run-times") || $("step-times") || matrixButton : step ? firstStepField() : operation;
  first?.focus();
}

function rememberProcedure(name) {
  try { localStorage.setItem("flowengine.procedure", name); } catch (_) { }
  const url = new URL(window.location.href);
  url.searchParams.set("procedure", name);
  window.history.replaceState(null, "", url);
}

function setProcedure(value, saved = true) {
  if (!value || typeof value !== "object" || !Array.isArray(value.steps)) throw new Error("У процедуры должен быть список steps");
  board.reset();
  procedure = structuredClone(value);
  savedName = saved ? procedure.name : null;
  board.restore();
  drafts = [];
  moving = null;
  lastMove = null;
  placementStatus("");
  procedure.parameters ||= {};
  $("proc-name").value = procedure.name;
  $("proc-title").value = procedure.title || "";
  $("proc-description").value = procedure.description || "";
  $("proc-draft").checked = Boolean(procedure.draft);
  closeVariables(false);
  resetStepEditor();
  renderParameterFields();
  renderSteps();
  savedText = saved ? JSON.stringify(procedure) : "";
  if (saved) rememberProcedure(procedure.name);
}

function confirmAction(message, accept) {
  const dialog = $("procedure-confirm");
  if (dialog.open) return Promise.resolve(false);
  $("confirm-message").textContent = message;
  $("confirm-accept").textContent = accept;
  dialog.returnValue = "cancel";
  dialog.showModal();
  return new Promise(resolve => dialog.addEventListener("close", () => resolve(dialog.returnValue === "accept"), { once: true }));
}
$("confirm-stop").onclick = () => { $("procedure-confirm").close("cancel"); $("abort-btn").click(); };
function mayReplaceProcedure() {
  syncHeader();
  if (!pendingStep() && !procedure.steps.length && !procedure.title && !procedure.description && !Object.keys(procedure.parameters).length) return true;
  return (!pendingStep() && JSON.stringify(procedure) === savedText)
    || confirmAction("Оставить текущую процедуру без сохранения изменений?", "Продолжить без сохранения");
}

function renderParameterFields(preserve = false) {
  let previous = {};
  if (preserve) { try { previous = parseParameters(); } catch (_) { } }
  const values = {};
  $("proc-parameter-fields").replaceChildren();
  for (const [name, definition] of Object.entries(procedure.parameters)) {
    const card = el("div", undefined, "parameter-field");
    card.dataset.variableCard = name;
    const label = el("label", definition.description || name);
    const input = definition.type === "boolean" ? el("select") : el("input");
    if (definition.type === "boolean") {
      for (const [v, text] of [["", "Не задано"], ["true", "Да"], ["false", "Нет"]]) {
        const option = el("option", text); option.value = v; input.append(option);
      }
    } else {
      input.type = ["number", "integer"].includes(definition.type) ? "number" : "text";
      input.step = definition.type === "integer" ? "1" : "any";
      if (definition.minimum != null) input.min = definition.minimum;
      if (definition.maximum != null) input.max = definition.maximum;
    }
    const current = previous[name] ?? definition.default;
    if (current != null) { values[name] = current; input.value = current; }
    input.dataset.parameter = name;
    input.dataset.type = definition.type;
    const configure = el("button", "Настроить"); configure.type = "button"; configure.dataset.configureParameter = name;
    const remove = el("button", "Удалить"); remove.type = "button"; remove.dataset.removeParameter = name;
    const controls = el("details", undefined, "procedure-variable-actions");
    const summary = el("summary", "⋯");
    summary.setAttribute("aria-label", `Действия с переменной ${name}`);
    controls.append(summary, configure, remove);
    label.append(input);
    card.append(label);
    if (definition.description && definition.description !== name) card.append(el("small", name));
    card.append(controls);
    $("proc-parameter-fields").append(card);
  }
  $("proc-parameters").value = JSON.stringify(values, null, 2);
  $("numeric-parameters").replaceChildren(...Object.entries(procedure.parameters)
    .filter(([, definition]) => ["number", "integer"].includes(definition.type))
    .map(([name, definition]) => { const option = el("option"); option.value = "${" + name + "}"; option.label = definition.description || name; return option; }));
  refreshVariableFilter();
}

function showVariableFeedback(message = "") {
  variableFeedback.textContent = message;
  variableFeedback.hidden = !message;
}

function collectParameterNames(value, names = new Set()) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) collectParameterNames(child, names);
  } else {
    const name = parameterName(value);
    if (name) names.add(name);
  }
  return names;
}

function closeVariablePicker(focus = false) {
  if (!variablePicker) return;
  const { button, select } = variablePicker;
  variablePicker = null;
  select.remove();
  button.setAttribute("aria-expanded", "false");
  if (focus) button.focus();
}

function bindVariable(input, name) {
  input.value = "${" + name + "}";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.focus();
}

function variableField(label, input, title) {
  const row = el("div", undefined, "procedure-value-field");
  const button = el("button", "Переменная", "procedure-bind-variable");
  button.type = "button";
  button.setAttribute("aria-label", `Переменная для поля «${title}»`);
  button.setAttribute("aria-expanded", "false");
  row.append(label, button);
  button.addEventListener("click", () => {
    if (busy || running) return;
    if (variablePicker?.button === button) { closeVariablePicker(true); return; }
    closeVariablePicker();
    const choices = Object.entries(procedure.parameters).filter(([, definition]) => ["number", "integer"].includes(definition.type));
    if (!choices.length) { openVariables({ opener: button, input }); return; }
    const select = el("select", undefined, "procedure-variable-picker");
    select.setAttribute("aria-label", `Выбрать переменную для «${title}»`);
    const placeholder = el("option", "Выберите переменную");
    placeholder.disabled = true;
    placeholder.value = "";
    select.append(placeholder);
    for (const [name, definition] of choices) {
      const option = el("option", definition.description ? `${definition.description} · ${name}` : name);
      option.value = name;
      select.append(option);
    }
    const create = el("option", "Создать переменную…");
    create.value = "+";
    select.append(create);
    select.value = parameterName(input.value) || "";
    select.addEventListener("change", () => {
      const chosen = select.value;
      if (chosen === "+") openVariables({ opener: button, input });
      else { closeVariablePicker(); bindVariable(input, chosen); }
    });
    select.addEventListener("keydown", event => {
      if (event.key === "Escape") { event.preventDefault(); closeVariablePicker(true); }
    });
    variablePicker = { button, select };
    button.setAttribute("aria-expanded", "true");
    row.append(select);
    select.focus();
  });
  return row;
}

function refreshVariableFilter() {
  let visible = 0;
  for (const card of $("proc-parameter-fields").querySelectorAll("[data-variable-card]")) {
    card.hidden = variableFilter !== null && !variableFilter.has(card.dataset.variableCard);
    if (!card.hidden) visible += 1;
  }
  $("procedure-variables-title").textContent = variableFilter ? "Переменные цикла" : "Переменные процедуры";
  allVariables.hidden = !variableFilter;
  variableEmpty.textContent = variableFilter ? "У этого цикла пока нет связанных переменных." : "Добавьте переменную, чтобы использовать одно значение в нескольких шагах.";
  variableEmpty.hidden = visible > 0;
}

function editVariableDefinition(name = "", input = null) {
  const definition = procedure.parameters[name];
  $("variable-definition").open = true;
  $("parameter-name").value = name;
  $("parameter-name").readOnly = Boolean(name);
  $("parameter-description").value = definition?.description || "";
  $("parameter-type").value = definition?.type || "number";
  $("parameter-type").disabled = Boolean(input);
  const literal = input?.value.trim().replace(",", ".");
  $("parameter-default").value = definition?.default ?? (literal && Number.isFinite(Number(literal)) ? literal : "");
  $("parameter-min").value = definition?.minimum ?? "";
  $("parameter-max").value = definition?.maximum ?? "";
  $("add-parameter").textContent = input ? "Создать и связать" : name ? "Применить" : "Создать переменную";
  showVariableFeedback();
  $(name ? "parameter-description" : "parameter-name").focus();
}

const variablesHome = $("procedure-variables-panel").parentElement;
function openVariables({ opener, input = null, cycle = null }) {
  if (busy || running) return;
  closeMatrix();
  closeVariablePicker();
  variableReturn = opener;
  variableInput = input;
  variableFilter = cycle ? collectParameterNames(cycle) : null;
  if ($("step-window").matches(":popover-open")) $("step-window").append($("procedure-variables-panel"));
  $("procedure-variables-panel").hidden = false;
  $("open-procedure-variables").setAttribute("aria-expanded", "true");
  $("run-parameters").open = true;
  $("variable-definition").open = false;
  $("parameter-name").readOnly = false;
  $("parameter-type").disabled = false;
  $("parameter-name").value = "";
  $("parameter-description").value = "";
  $("parameter-type").value = "number";
  for (const id of ["parameter-default", "parameter-min", "parameter-max"]) $(id).value = "";
  $("add-parameter").textContent = "Создать переменную";
  refreshVariableFilter();
  showVariableFeedback();
  if (input) editVariableDefinition("", input);
  else {
    $("procedure-variables-title").tabIndex = -1;
    $("procedure-variables-title").focus();
  }
}

function closeVariables(restore = true) {
  const target = variableReturn;
  $("procedure-variables-panel").hidden = true;
  if ($("procedure-variables-panel").parentElement !== variablesHome) variablesHome.insertBefore($("procedure-variables-panel"), $("step-tree").nextSibling);
  $("open-procedure-variables").setAttribute("aria-expanded", "false");
  variableReturn = variableInput = variableFilter = null;
  if (restore) {
    renderSteps();
    (target?.isConnected ? target : $("open-procedure-variables")).focus();
  }
}

$("open-procedure-variables").addEventListener("click", event => openVariables({ opener: event.currentTarget }));
cycleVariables.addEventListener("click", () => openVariables({ opener: cycleVariables, cycle: editing }));
$("close-procedure-variables").addEventListener("click", () => closeVariables());
$("procedure-variables-panel").addEventListener("keydown", event => {
  if (event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); closeVariables(); }
});
allVariables.addEventListener("click", () => {
  variableFilter = null;
  refreshVariableFilter();
  $("procedure-variables-title").focus();
});

$("add-parameter").addEventListener("click", () => {
  if (busy || running) return;
  try {
    const name = $("parameter-name").value.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error("Имя параметра: латинские буквы, цифры и _, первая — буква или _.");
    if (!$("parameter-name").readOnly && Object.hasOwn(procedure.parameters, name)) throw new Error("Это имя уже занято. Откройте настройки существующей переменной.");
    if (["__proto__", "constructor", "prototype"].includes(name)) throw new Error("Выберите другое имя переменной.");
    const type = $("parameter-type").value;
    const raw = $("parameter-default").value.trim();
    if (!raw) throw new Error("Укажите значение по умолчанию.");
    let value = raw;
    if (["number", "integer"].includes(type)) {
      value = Number(raw);
      if (!Number.isFinite(value) || (type === "integer" && !Number.isInteger(value))) throw new Error("Укажите число нужного типа.");
    } else if (type === "boolean") {
      if (!["true", "false", "да", "нет"].includes(raw.toLowerCase())) throw new Error("Для Да / нет введите true/false или да/нет.");
      value = ["true", "да"].includes(raw.toLowerCase());
    }
    const definition = {type, description: $("parameter-description").value.trim(), default: value};
    if (["number", "integer"].includes(type)) {
      for (const [key, id] of [["minimum", "parameter-min"], ["maximum", "parameter-max"]]) {
        if ($(id).value.trim()) definition[key] = Number($(id).value);
      }
      if (definition.minimum != null && value < definition.minimum || definition.maximum != null && value > definition.maximum) throw new Error("Значение по умолчанию должно быть внутри границ.");
    }
    const values = parseParameters(); values[name] = value;
    procedure.parameters[name] = definition;
    $("proc-parameters").value = JSON.stringify(values);
    renderParameterFields(true); syncEditor();
    const input = variableInput;
    $("variable-definition").open = false;
    if (input?.isConnected) {
      closeVariables(false);
      bindVariable(input, name);
    } else {
      showVariableFeedback(`Переменная «${definition.description || name}» сохранена в редакторе.`);
      $("proc-parameter-fields").querySelector(`[data-parameter="${name}"]`)?.focus();
    }
  } catch (error) { showVariableFeedback(error.message); }
});

$("proc-parameter-fields").addEventListener("click", event => {
  const edit = event.target.dataset.configureParameter;
  const name = event.target.dataset.removeParameter;
  if (edit && !busy && !running) {
    event.target.closest("details").open = false;
    editVariableDefinition(edit);
  }
  if (!name || busy || running) return;
  if (collectParameterNames([...procedure.steps, ...drafts]).has(name)) { showVariableFeedback("Переменная используется в шагах. Сначала уберите связь в соответствующем поле."); return; }
  delete procedure.parameters[name]; renderParameterFields(true); syncEditor();
  $("procedure-variables-title").focus();
});

$("proc-parameter-fields").addEventListener("input", () => {
  closeMatrix();
  const values = {};
  for (const input of $("proc-parameter-fields").querySelectorAll("[data-parameter]")) {
    if (input.value === "") continue;
    const type = input.dataset.type;
    values[input.dataset.parameter] = type === "boolean" ? input.value === "true" : ["number", "integer"].includes(type) ? Number(input.value) : input.value;
  }
  $("proc-parameters").value = JSON.stringify(values, null, 2);
});
$("proc-parameters").addEventListener("input", closeMatrix);

function field(key, title, value = "", choices = null, allowVariable = true) {
  const label = el("label", title);
  const input = choices ? el("select") : el("input");
  const numeric = !choices && ["feedrate", "duration_s", "seconds", "value", "acceleration", "volume_ul", "flow_ul_min", "times"].includes(key);
  input.id = `step-${key}`;
  if (choices) {
    for (const choice of choices) {
      const [v, text] = Array.isArray(choice) ? choice : [choice, choice];
      const option = el("option", text); option.value = v; input.append(option);
    }
    if (value !== "" && ![...input.options].some(o => o.value === String(value))) {
      const option = el("option", `${value} (нет в текущем профиле)`); option.value = value; input.append(option);
    }
  } else {
    input.type = "text";
    if (numeric) input.setAttribute("list", "numeric-parameters");
  }
  if (value != null && value !== "") input.value = String(value);
  label.append(input);
  $("step-fields").append(numeric && allowVariable ? variableField(label, input, title) : label);
  return input;
}

function help(text) {
  let details = $("step-fields").querySelector(".procedure-step-help");
  if (!details) {
    details = el("details", undefined, "procedure-step-help");
    details.append(el("summary", "Справка по шагу"));
    $("step-fields").append(details);
  }
  details.append(el("p", text, "hint step-help"));
}

function repeatCountEditor(step) {
  const name = parameterName(step.times);
  const definition = name && procedure.parameters[name];
  if (!definition || !["number", "integer"].includes(definition.type)) {
    field("times", "Число повторов", step.times ?? 1);
    return;
  }
  const label = el("label", "Число повторов");
  const count = el("input");
  count.id = "step-run-times";
  count.type = "number";
  count.min = Math.max(1, Math.ceil(definition.minimum ?? 1));
  count.max = Math.min(1000, Math.floor(definition.maximum ?? 1000));
  count.step = "1";
  count.value = repeatCount(step) ?? "";
  label.append(count);
  $("step-fields").append(label);
  const binding = field("times", "Ссылка на параметр", step.times, null, false);
  const bindingField = binding.closest("label");
  bindingField.classList.add("procedure-count-binding");
  $("step-editor-advanced").append(bindingField);
  count.addEventListener("change", () => {
    if (!count.value || !count.reportValidity()) { count.value = repeatCount(step) ?? ""; return; }
    try {
      const values = parseParameters();
      checkRepeatSettingsCount(step, count.valueAsNumber);
      values[name] = count.valueAsNumber;
      definition.default = count.valueAsNumber;
      $("proc-parameters").value = JSON.stringify(values, null, 2);
      const matchingField = [...$("proc-parameter-fields").querySelectorAll("[data-parameter]")].find(input => input.dataset.parameter === name);
      if (matchingField) matchingField.value = String(values[name]);
      closeMatrix();
      renderSteps();
    } catch (error) { count.value = repeatCount(step) ?? ""; show(error.message); }
  });
  binding.addEventListener("input", () => { count.disabled = binding.value !== step.times; });
}

function checkRepeatSettingsCount(step, count) {
  const exact = Object.keys(step.overrides || {}).map(Number);
  const keys = Object.values(step.ramps || {}).flatMap(rule => (rule.points || []).map(point => point.repeat));
  const highest = Math.max(0, ...exact, ...keys);
  if (count < highest) throw new Error(`Повтор ${highest} используется в матрице или кривой. Сначала уберите его настройку.`);
}

function childParameterFields(selected, parameters) {
  const panel = el("div");
  panel.id = "child-parameter-fields";
  panel.className = "step-fields";
  const json = field("parameters", "Параметры дочерней процедуры (JSON, дополнительно)", JSON.stringify(parameters));
  const details = el("details");
  details.append(el("summary", "Параметры в JSON"), json.closest("label"));
  $("step-fields").append(panel, details);
  function render(values) {
    panel.replaceChildren();
    const child = knownProcedures.find(p => p.name === selected.value);
    const definitions = child?.parameter_definitions || {};
    const hasParameters = Object.keys(definitions).length > 0;
    details.hidden = !hasParameters && !Object.keys(values).length;
    panel.hidden = !hasParameters && Boolean(child) && !child.draft;
    if (!child) panel.append(el("p", "Выберите сохранённую процедуру.", "hint"));
    else if (child.draft) panel.append(el("p", "Выбранная процедура пока сохранена как черновик.", "hint"));
    for (const [name, definition] of Object.entries(definitions)) {
      const label = el("label", definition.description || name);
      const input = el("input");
      input.dataset.childParameter = name;
      input.dataset.type = definition.type;
      input.value = values[name] == null ? "" : String(values[name]);
      input.placeholder = definition.default == null ? "Обязательный параметр" : `По умолчанию: ${definition.default}`;
      if (["number", "integer"].includes(definition.type)) input.setAttribute("list", "numeric-parameters");
      input.addEventListener("input", () => {
        input.setCustomValidity("");
        try {
          const mapped = JSON.parse(json.value || "{}");
          const text = input.value.trim();
          if (!text) delete mapped[name];
          else if (/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(text)) mapped[name] = text;
          else if (["number", "integer"].includes(definition.type)) {
            mapped[name] = number(text);
            if (definition.type === "integer" && !Number.isInteger(mapped[name])) throw new Error("Нужно целое число");
            if (definition.minimum != null && mapped[name] < definition.minimum) throw new Error(`Минимум: ${definition.minimum}`);
            if (definition.maximum != null && mapped[name] > definition.maximum) throw new Error(`Максимум: ${definition.maximum}`);
          } else if (definition.type === "boolean") {
            if (!["true", "false"].includes(text)) throw new Error("Введите true или false");
            mapped[name] = text === "true";
          } else mapped[name] = input.value;
          json.value = JSON.stringify(mapped);
        } catch (error) { input.setCustomValidity(error.message); }
      });
      label.append(input); panel.append(label);
    }
  }
  selected.addEventListener("change", () => { json.value = "{}"; render({}); });
  json.addEventListener("change", () => {
    try { render(JSON.parse(json.value || "{}")); } catch (error) { show(error.message); }
  });
  render(parameters);
}
function axisChoices() { return axes().map(a => [a.marlin_axis, `${a.marlin_axis} · ${a.name} (${a.units})`]); }
function motionAxisChoices() { return axisChoices().filter(([axis]) => !valves().some(v => v.axis === axis)); }
function motionDirection(axis, direction) {
  const sign = Number(direction) === -1 ? "−" : "+";
  const cfg = axes().find(a => a.marlin_axis === axis);
  if (!cfg?.axis_calibration || cfg.kind !== "syringe_pump") return sign;
  const toward = Number(direction) === (cfg.axis_calibration.positive_toward_motor ? 1 : -1);
  return `${sign} · ${toward ? "к мотору · набор" : "от мотора · подача"}`;
}
function directionChoices(axis) { return [1, -1].map(d => [String(d), motionDirection(axis, d)]); }
function intakeHint() {
  return axes().filter(a => a.kind === "syringe_pump" && a.axis_calibration).map(a =>
    `${a.marlin_axis}: набор ${a.axis_calibration.positive_toward_motor ? "+" : "−"} к мотору`).join("; ");
}
function axisUnit(axis) { const unit = axes().find(a => a.marlin_axis === axis)?.units || "ед. оси"; return ({mm:"мм", deg:"°"})[unit] || unit; }
function speedUnit(axis, unit = "axis/min") { return unit === "steps/s" ? "STEP/с" : axisUnit(axis) + (unit === "axis/s" ? "/с" : "/мин"); }
function valveChoices() { return valves().map(v => [v.name, `${valveNames[v.name] || v.name} · ${v.axis}`]); }
function pumpChoices() { return pumps().map(p => [p.name, `${pumpNames[p.name] || p.name} · ${p.axis}`]); }
function speedFields(s) { field("feedrate", "Скорость, ед. оси/мин (пусто — из профиля)", s.feedrate); field("acceleration", "Ускорение, ед. оси/с² (необязательно)", s.acceleration); }
function motionTimingFields(s, independent = false) {
  const choices = [["speed", independent ? "Расстояние и общая скорость" : "Расстояние и скорость"], ["duration", independent ? "Расстояние и общее время" : "Расстояние и время"]];
  if (independent) choices.push(["independent", "Своя скорость для каждого насоса"]);
  const mode = field("timing", "Как задать ход", s.axis_feedrates ? "independent" : s.duration_s != null ? "duration" : "speed", choices);
  const speed = field("feedrate", "Скорость (пусто — из профиля)", s.feedrate);
  const duration = field("duration_s", "Номинальное время хода, с", s.duration_s);
  const toggle = () => {
    speed.closest("label").hidden = mode.value !== "speed";
    duration.closest("label").hidden = mode.value !== "duration";
    if (independent) for (const label of $("step-fields").querySelectorAll("[data-individual-speed]")) label.hidden = mode.value !== "independent";
  };
  mode.addEventListener("change", toggle); toggle();
  field("acceleration", "Ускорение, ед. оси/с² (необязательно)", s.acceleration);
}

function renderStepFields(s = {}) {
  closeVariablePicker();
  $("step-editor-advanced").querySelector(".procedure-count-binding")?.remove();
  $("step-fields").replaceChildren();
  const op = $("step-op").value;
  if (["home", "home_valve"].includes(op)) field("only_if_needed", "Когда искать ноль", String(s.only_if_needed ?? (s.op ? false : true)), [["true", "Только если привязка потеряна"], ["false", "Повторно, даже если ноль уже найден"]]);
  if (op === "parallel") {
    field("acceleration", "Общее ускорение (необязательно)", s.acceleration);
    if (!s.steps?.length) help("Добавьте внутрь шаги отдельных осей или кранов.");
  } else if (op === "set_valves") {
    for (const valve of valves()) {
      const choices = [["", "Без изменения"], ["A", "Положение A"], ["B", "Положение B"],
        ...Object.entries(valve.position_names || {}).map(([name, slot]) => [name, `${name} (${slot})`])];
      const input = field(`group-valve-${valve.axis}`, valveNames[valve.name] || valve.name, s.positions?.[valve.name] || "", choices);
      input.dataset.groupValve = valve.name;
    }
    help("Выберите сохранённые положения минимум двух кранов. При срабатывании общего концевика остановятся все движущиеся узлы.");
  } else if (op === "set_valve" || op === "home_valve") {
    const selectedValve = field("name", "Кран", s.name, valveChoices());
    if (op === "set_valve") {
      const position = field("position", "Сохранённая позиция", s.position || "A", []);
      const refreshPositions = () => {
        const valve = valves().find(v => v.name === selectedValve.value);
        const choices = [["A", "A · положение 1"], ["B", "B · положение 2"], ...Object.entries(valve?.position_names || {}).map(([name, slot]) => [name, `${name} (${slot})`])];
        const previous = position.value || s.position || "A";
        position.replaceChildren(...choices.map(([name, title]) => { const option = el("option", title); option.value = name; return option; }));
        if (choices.some(([name]) => name === previous)) position.value = previous;
      };
      selectedValve.addEventListener("change", refreshPositions);
      refreshPositions();
      speedFields(s);
    }
    help("HOME — ноль по одному микрику. Рабочие A/B — сохранённые смещения от нуля. Позиции и параметры поиска HOME настраиваются на странице кранов.");
  } else if (["home", "motors", "require_reference"].includes(op)) {
    field("axes", "Оси через запятую", s.axes?.join(",") ?? (op === "motors" ? "" : "X,Y"));
    if (op === "motors") field("enabled", "Действие", String(s.enabled ?? false), [["false", "Отключить удержание"], ["true", "Включить удержание"]]);
    help(op === "require_reference" ? "Проверяет привязку без движения. Ноль автоматически не устанавливает." : op === "home" ? "Готовые оси можно пропустить. Полный промер хода не повторяется. Пустое поле — все узлы с HOME, без U." : "Отключение удержания завершает сеанс и сбрасывает нули. Для серии процедур оставьте моторы включёнными; в конце всей работы отпустите их кнопкой над конструктором.");
  } else if (op === "move") {
    field("axis", "Ось", s.axis, motionAxisChoices());
    field("kind", "Перемещение", s.to != null ? "to" : "by", [["to", "В координату"], ["by", "На смещение"]]);
    field("value", "Величина или ${parameter}", s.to ?? s.by);
    motionTimingFields(s);
    field("units", "Единицы перемещения", s.units || "axis", [["axis", "Единицы оси из профиля"], ["steps", "Импульсы STEP"]]);
    field("speed_units", "Единицы скорости", s.speed_units || "axis/min", ["axis/min", "axis/s", "steps/s"]);
    help(`${intakeHint()}. «На смещение» задаёт ход от текущего положения, «В координату» — абсолютную цель. Заданное время не учитывает разгон и торможение.`);
  } else if (op === "move_for") {
    const axis = field("axis", "Ось", s.axis, motionAxisChoices());
    const direction = field("direction", "Направление", String(s.direction ?? 1), directionChoices(axis.value));
    axis.addEventListener("change", () => {
      const selected = direction.value;
      direction.replaceChildren(...directionChoices(axis.value).map(([value, title]) => { const option = el("option", title); option.value = value; return option; }));
      direction.value = selected;
    });
    field("feedrate", "Скорость", s.feedrate ?? 120);
    field("speed_units", "Единицы скорости", s.speed_units || "axis/min", [["axis/min", "Единицы оси/мин (X/Y: мм/мин)"], ["axis/s", "Единицы оси/с (X/Y: мм/с)"], ["steps/s", "STEP/с"]]);
    field("seconds", "Время движения, с", s.seconds ?? 2);
    field("acceleration", "Ускорение, ед. оси/с² (необязательно)", s.acceleration);
    help("Планируется ход: скорость × время. Например, 120 мм/мин × 2 с = 4 мм. Разгон и торможение увеличивают фактическое время. Нужен HOME; настройки объёма здесь не используются.");
  } else if (op === "move_multi_for") {
    for (const axis of axes().filter(a => ["syringe_pump", "peristaltic_pump"].includes(a.kind))) {
      const move = s.axes?.[axis.marlin_axis];
      const row = el("fieldset"); row.dataset.timedAxis = axis.marlin_axis;
      const pump = pumps().find(p => p.axis === axis.marlin_axis);
      row.append(el("legend", `${axis.marlin_axis} · ${pumpNames[pump?.name] || axis.name}`));
      const enabledLabel = el("label", "Участвует"); const enabled = el("input"); enabled.type = "checkbox"; enabled.dataset.timedEnabled = ""; enabled.checked = Boolean(move); enabledLabel.prepend(enabled); row.append(enabledLabel);
      const directionLabel = el("label", "Направление"); const direction = el("select"); direction.dataset.timedDirection = "";
      for (const [value, title] of directionChoices(axis.marlin_axis)) { const option = el("option", title); option.value = value; direction.append(option); }
      direction.value = String(move?.direction ?? 1); directionLabel.append(direction); row.append(directionLabel);
      const speedLabel = el("label", `Скорость привода ${axis.marlin_axis}`); const speed = el("input"); speed.dataset.timedFeedrate = ""; speed.setAttribute("list", "numeric-parameters"); speed.value = move?.feedrate ?? 120; speedLabel.append(speed); row.append(speedLabel);
      const unitsLabel = el("label", "Единицы скорости"); const units = el("select"); units.dataset.timedUnits = "";
      for (const value of ["axis/min", "axis/s", "steps/s"]) { const option = el("option", speedUnit(axis.marlin_axis, value)); option.value = value; units.append(option); }
      units.value = move?.speed_units || "axis/min"; unitsLabel.append(units); row.append(unitsLabel);
      const toggle = () => { direction.disabled = speed.disabled = units.disabled = !enabled.checked; };
      enabled.addEventListener("change", toggle); toggle(); $("step-fields").append(row);
    }
    field("seconds", "Общее номинальное время подачи, с", s.seconds ?? 10);
    field("acceleration", "Ускорение (необязательно)", s.acceleration);
    help("Оба насоса работают весь этап одним совместным ходом. У каждого своя скорость и направление; расстояния рассчитываются автоматически. Разгон и торможение добавляют время. Для объёмов и расходов в мкл используйте «Насосы вместе: объём и расход каждого» после измерения коэффициентов.");
  } else if (op === "move_multi") {
    const grid = el("div", undefined, "multi-axis-fields");
    for (const axis of axes().filter(a => !valves().some(v => v.axis === a.marlin_axis))) {
      const row = el("fieldset"); row.append(el("legend", `${axis.marlin_axis} · ${axis.name} (${axisUnit(axis.marlin_axis)})`));
      const distanceLabel = el("label", "Координата / смещение");
      const input = el("input"); input.dataset.multiAxis = axis.marlin_axis; input.placeholder = "Пусто — не участвует"; input.value = s.axes?.[axis.marlin_axis] ?? "";
      distanceLabel.append(input); row.append(distanceLabel);
      const speedLabel = el("label", `Скорость ${axis.marlin_axis}, ${speedUnit(axis.marlin_axis)}`); speedLabel.dataset.individualSpeed = "";
      const speed = el("input"); speed.dataset.axisFeedrate = axis.marlin_axis; speed.setAttribute("list", "numeric-parameters"); speed.value = s.axis_feedrates?.[axis.marlin_axis] ?? axis.feedrate_default;
      speedLabel.append(speed); row.append(speedLabel); grid.append(row);
    }
    $("step-fields").append(grid);
    field("relative", "Координаты", String(s.relative ?? false), [["false", "Абсолютные"], ["true", "Смещения"]]);
    motionTimingFields(s, true);
    help(`${intakeHint()}. Для набора задавайте «Смещения» со знаком нужного направления. В режиме «Своя скорость для каждого насоса» насосы начинают вместе и завершают каждый свой ход. Пустая координата исключает ось. Разгон и торможение влияют на время.`);
  } else if (op === "pump") {
    field("name", "Насос", s.name, pumpChoices());
    field("volume_ul", "Объём, мкл", s.volume_ul);
    field("flow_ul_min", "Расход, мкл/мин", s.flow_ul_min);
    field("direction", "Направление", s.direction || "dispense", [["dispense", "Подача"], ["aspirate", "Забор"]]);
    field("acceleration", "Ускорение, ед. оси/с² (необязательно)", s.acceleration);
    help("Для подачи объёма нужен откалиброванный коэффициент мкл/ед. оси.");
  } else if (op === "pump_multi") {
    for (const pump of pumps()) {
      const dose = s.pumps?.[pump.name] || {};
      const row = el("fieldset"); row.dataset.pump = pump.name;
      row.append(el("legend", `${pumpNames[pump.name] || pump.name} · ${pump.axis}`));
      for (const [key, title] of [["volume_ul", "Объём, мкл"], ["flow_ul_min", "Расход, мкл/мин"]]) {
        const label = el("label", title); const input = el("input"); input.dataset.doseField = key; input.value = dose[key] ?? ""; label.append(input); row.append(label);
      }
      const select = el("select"); select.dataset.doseField = "direction";
      for (const [v, text] of [["dispense", "Подача"], ["aspirate", "Забор"]]) { const option = el("option", text); option.value = v; select.append(option); }
      select.value = dose.direction || "dispense"; row.append(select); $("step-fields").append(row);
      const time = el("output", "Время рассчитаем из объёма и расхода"); row.append(time);
      const updateTime = () => {
        const volume = Number(row.querySelector('[data-dose-field="volume_ul"]').value);
        const flow = Number(row.querySelector('[data-dose-field="flow_ul_min"]').value);
        time.textContent = volume > 0 && flow > 0 ? `Номинальное время: ${(60 * volume / flow).toFixed(2)} с` : "Время рассчитаем при проверке параметров";
      };
      row.addEventListener("input", updateTime); updateTime();
    }
    field("acceleration", "Ускорение (необязательно)", s.acceleration);
    help("Каждому насосу задайте свой объём и расход. Оба начинают вместе; время каждого считается как 60 × объём / расход. Закончивший свою дозу насос останавливается. Для одновременного окончания задайте одинаковое отношение объём/расход. Нужны измеренные коэффициенты насосов; пустые насосы не участвуют.");
  } else if (op === "dwell") field("seconds", "Пауза, с", s.seconds ?? 1);
  else if (op === "log" || op === "require_setup") {
    field("message", op === "log" ? "Текст сообщения" : "Что требуется настроить", s.message);
    if (op === "require_setup") help("Этот пункт сохраняет незавершённую часть плана. Запуск будет запрещён, пока вы не замените или не удалите его.");
  } else if (op === "checkpoint") field("name", "Отметка этапа", s.name);
  else if (op === "repeat_inline") repeatCountEditor(s);
  else if (op === "call" || op === "repeat") {
    if (op === "repeat") repeatCountEditor(s);
    const selected = field("procedure", op === "repeat" ? "Что повторять" : "Сохранённая процедура", s.procedure,
      knownProcedures.filter(p => p.ok && p.name !== procedure.name).map(p => [p.name, `${p.title || p.name}${p.draft ? " · черновик" : ""}`]));
    childParameterFields(selected, s.parameters || {});
  } else if (op === "read_sensors") {
    field("sensor_names", "Имена датчиков через запятую (пусто — все)", s.names?.join(", ") || "");
    field("samples", "Число измерений, 1–1000", s.samples ?? 1);
    field("interval_s", "Пауза между ответом и следующим чтением, с (от 0,1)", s.interval_s ?? 1);
    field("require_available", "Если прошивка не вернула сигнал", String(s.require_available ?? false), [["false", "Записать «недоступен»"], ["true", "Остановить процедуру с ошибкой"]]);
    help("Только чтение M105, без включения нагревателей. Источники задаются в профиле → Датчики. Серия измерений выполняется последовательно, не параллельно движению.");
  }
  else if (["seek", "test_reference"].includes(op)) {
    field("axis", "Ось", s.axis, axisChoices());
    field("channel", "Проверенное имя входа", s.channel);
    field("by", "Предельное смещение со знаком", s.by);
    field("feedrate", "Скорость, ед. оси/мин", s.feedrate);
    if (op === "seek") field("zero", "Установить ноль при касании", String(s.zero ?? false), [["false", "Нет"], ["true", "Да"]]);
    else {
      field("reference_feedrate", "Скорость точного подхода", s.reference_feedrate);
      field("backoff", "Отход", s.backoff);
      field("tolerance_pulses", "Допуск, импульсы STEP", s.tolerance_pulses);
      field("repeats", "Повторения", s.repeats ?? 3);
      field("acceleration", "Ускорение (необязательно)", s.acceleration);
    }
    help("Требуется подтверждённый firmware-stopped probe. Для кранов используйте Home крана.");
  }
}

function number(value, required = true) {
  const text = String(value ?? "").trim();
  if (!text) { if (!required) return undefined; throw new Error("Числовое поле не заполнено"); }
  if (/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(text)) return text;
  const n = Number(text);
  if (!Number.isFinite(n)) throw new Error(`Ожидается число или ссылка на параметр: ${text}`);
  return n;
}

function buildStep() {
  const op = $("step-op").value;
  if (!op) throw new Error("Выберите действие.");
  const owner = editing ? findStep(stepKey(editing))?.owner : insertion?.owner;
  if (!acceptsGroupAction(owner, op, editing)) throw new Error("Для этого блока выберите совместимое действие.");
  const s = { op };
  const value = key => $(`step-${key}`)?.value;
  const numeric = (keys, required = true) => { for (const key of keys) { const n = number(value(key), required); if (n !== undefined) s[key] = n; } };
  if ($("step-title").value.trim()) s.title = $("step-title").value.trim();
  if (["home_valve", "set_valve", "checkpoint", "pump"].includes(op)) { s.name = value("name"); if (!s.name) throw new Error("Выберите узел / укажите имя"); }
  if (op === "set_valves") {
    s.positions = Object.fromEntries([...$("step-fields").querySelectorAll("[data-group-valve]")]
      .filter(input => input.value).map(input => [input.dataset.groupValve, input.value]));
    if (Object.keys(s.positions).length < 2) throw new Error("Выберите минимум два крана");
  }
  if (op === "set_valve") { s.position = value("position"); numeric(["feedrate", "acceleration"], false); }
  if (["home", "motors", "require_reference"].includes(op)) { const a = value("axes").split(",").map(v => v.trim()).filter(Boolean); s.axes = a.length ? a : null; if (op === "require_reference" && !a.length) throw new Error("Укажите оси для проверки нулей"); }
  if (op === "motors") s.enabled = value("enabled") === "true";
  if (["home", "home_valve"].includes(op)) s.only_if_needed = value("only_if_needed") === "true";
  if (op === "move") { s.axis = value("axis"); s[value("kind")] = number(value("value")); s.units = value("units"); s.speed_units = value("speed_units"); numeric(value("timing") === "duration" ? ["duration_s"] : ["feedrate"], value("timing") === "duration"); numeric(["acceleration"], false); }
  if (op === "move_for") { s.axis = value("axis"); s.direction = Number(value("direction")); s.speed_units = value("speed_units"); numeric(["feedrate", "seconds"]); numeric(["acceleration"], false); }
  if (op === "move_multi_for") {
    s.axes = {};
    for (const row of $("step-fields").querySelectorAll("[data-timed-axis]")) {
      if (!row.querySelector("[data-timed-enabled]").checked) continue;
      s.axes[row.dataset.timedAxis] = {direction: Number(row.querySelector("[data-timed-direction]").value), feedrate: number(row.querySelector("[data-timed-feedrate]").value), speed_units: row.querySelector("[data-timed-units]").value};
    }
    if (Object.keys(s.axes).length < 2) throw new Error("Выберите минимум два насоса");
    numeric(["seconds"]); numeric(["acceleration"], false);
  }
  if (op === "move_multi") {
    s.axes = {};
    for (const input of $("step-fields").querySelectorAll("[data-multi-axis]")) { if (input.value.trim()) s.axes[input.dataset.multiAxis] = number(input.value); }
    if (Object.keys(s.axes).length < 2) throw new Error("Для совместного движения укажите минимум две оси");
    s.relative = value("relative") === "true";
    if (value("timing") === "independent") {
      s.axis_feedrates = {};
      for (const input of $("step-fields").querySelectorAll("[data-axis-feedrate]")) {
        if (input.dataset.axisFeedrate in s.axes) s.axis_feedrates[input.dataset.axisFeedrate] = number(input.value);
      }
    } else numeric(value("timing") === "duration" ? ["duration_s"] : ["feedrate"], value("timing") === "duration");
    numeric(["acceleration"], false);
  }
  if (op === "pump") { numeric(["volume_ul", "flow_ul_min"]); s.direction = value("direction"); numeric(["acceleration"], false); }
  if (op === "pump_multi") {
    s.pumps = {};
    for (const row of $("step-fields").querySelectorAll("[data-pump]")) {
      const dose = key => row.querySelector(`[data-dose-field="${key}"]`).value;
      if (!dose("volume_ul").trim() && !dose("flow_ul_min").trim()) continue;
      s.pumps[row.dataset.pump] = { volume_ul: number(dose("volume_ul")), flow_ul_min: number(dose("flow_ul_min")), direction: dose("direction") };
    }
    if (Object.keys(s.pumps).length < 2) throw new Error("Укажите минимум два насоса");
    numeric(["acceleration"], false);
  }
  if (op === "dwell") numeric(["seconds"]);
  if (["log", "require_setup"].includes(op)) { s.message = value("message"); if (!s.message.trim()) throw new Error("Заполните текст шага"); }
  if (op === "call" || op === "repeat") {
    for (const input of $("child-parameter-fields").querySelectorAll("input")) if (!input.reportValidity()) throw new Error(input.validationMessage);
    s.procedure = value("procedure"); s.parameters = JSON.parse(value("parameters") || "{}");
    if (!s.procedure) throw new Error("Выберите сохранённую процедуру");
    if (!s.parameters || typeof s.parameters !== "object" || Array.isArray(s.parameters)) throw new Error("Параметры должны быть объектом");
  }
  if (op === "repeat" || op === "repeat_inline") {
    numeric(["times"]);
    if (typeof s.times === "number" && (!Number.isInteger(s.times) || s.times < 1 || s.times > 1000)) throw new Error("Число повторений — целое от 1 до 1000");
  }
  if (op === "parallel" || op === "repeat_inline") s.steps = editing?.op === op ? editing.steps : [];
  if (op === "parallel") numeric(["acceleration"], false);
  if (isRepeat(s)) {
    if (editing?.op === op && hasRepeatSettings(editing)) {
      if (op === "repeat" && s.procedure !== editing.procedure) throw new Error("Перед сменой процедуры сбросьте изменения в матрице цикла.");
      for (const key of ["overrides", "ramps", "source_revision"]) if (editing[key]) s[key] = editing[key];
    }
    if (typeof s.times === "number") checkRepeatSettingsCount(s, s.times);
  }
  if (op === "read_sensors") {
    numeric(["samples", "interval_s"]);
    const names = value("sensor_names").split(",").map(n => n.trim()).filter(Boolean);
    if (names.length) s.names = names;
    s.require_available = value("require_available") === "true";
  }
  if (["seek", "test_reference"].includes(op)) {
    s.axis = value("axis"); s.channel = value("channel"); numeric(["by", "feedrate"]);
    if (op === "seek") s.zero = value("zero") === "true";
    else { numeric(["reference_feedrate", "backoff", "tolerance_pulses", "repeats"]); numeric(["acceleration"], false); }
  }
  return s;
}

function parseParameters() {
  const data = JSON.parse($("proc-parameters").value || "{}");
  if (!data || Array.isArray(data) || typeof data !== "object") throw new Error("Параметры запуска должны быть объектом JSON");
  return data;
}

async function reload() {
  knownProcedures = await api.procedures();
  $("proc-list").replaceChildren();
  for (const p of knownProcedures) {
    const item = el("li");
    if (!p.ok) item.textContent = `${p.file}: ${p.error}`;
    else {
      const button = el("button", p.title || p.name); button.type = "button"; button.dataset.open = p.name;
      item.append(button, el("small", `${p.steps} шагов · ${p.composite ? "составная" : "атомарная"} · ${p.draft ? "черновик" : "сценарий"}`));
      if (p.description) button.title = p.description;
    }
    $("proc-list").append(item);
  }
  updateButtons();
}

async function saveCurrent() {
  if (pendingStep()) throw new Error("Примените изменения шага и разместите созданные шаги в процедуре.");
  if (hasStep(procedure.steps, step => step.op === "repeat_inline" && !step.steps?.length)) throw new Error("Добавьте шаги внутрь пустого цикла.");
  if (hasStep(procedure.steps, step => step.op === "parallel" && (step.steps?.length || 0) < 2)) throw new Error("Добавьте в блок «Одновременно» хотя бы два действия.");
  syncHeader();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(procedure.name)) throw new Error("Имя файла: до 64 латинских букв, цифр, _ и -; первый символ — буква или цифра");
  const saved = await api.saveProcedure(procedure.name, procedure);
  savedName = procedure.name;
  board.remember();
  syncEditor();
  savedText = JSON.stringify(procedure);
  rememberProcedure(procedure.name);
  await reload();
  return saved;
}

async function action(fn) {
  if (busy || running) return;
  busy = true; updateButtons();
  try { await fn(); }
  catch (error) { show(error.message); }
  finally { busy = false; updateButtons(); }
}

function previewReport(report) {
  show(report, `Проверено ${report.steps.length} шагов. Команды на аппарат не отправлялись.`);
  const header = el("div", undefined, "procedure-tree-heading");
  const title = el("h3", "Предпросмотр");
  title.tabIndex = -1;
  const close = el("button", "К шагам");
  close.type = "button";
  close.addEventListener("click", () => {
    $("proc-feedback").replaceChildren();
    $("preview-proc").focus();
  });
  header.append(title, close);
  $("proc-feedback").prepend(header);
  const issues = report.execution_issues || [];
  if (report.draft) $("proc-feedback").append(el("p", "Черновик: при запуске проверим готовность и снимем эту отметку после подтверждения запуска."));
  for (const warning of report.session_warnings || []) $("proc-feedback").append(el("p", warning, "hint"));
  issues.push(...(report.readiness_issues || []));
  if (issues.length) {
    const list = el("ul", undefined, "preview-issues");
    for (const issue of issues) list.append(el("li", issue
      .replace(/^step (\d+): /, "Шаг $1: ")
      .replace("shared_valve_endstop channel is not configured", "Не выбран общий вход концевиков на странице кранов")
      .replace("valve A/B commissioning required", "Рабочие положения крана A/B ещё не подтверждены")
      .replace("pump is unknown or uncalibrated", "Насос не определён или не откалиброван по объёму")));
    $("proc-feedback").append(el("strong", "Что осталось настроить:"), list);
  } else $("proc-feedback").append(el("p", "Статических ошибок не найдено. Физические позиции проверяются на установке."));
  const sequenceDetails = el("details");
  const sequence = el("ol");
  report.steps.slice(0, 60).forEach((step, index) => {
    const item = el("li", `${step.title || opNames[step.op] || step.op}: ${describeStep(step)}`);
    item.append(el("small", report.step_paths?.[index] || "", "hint"));
    sequence.append(item);
  });
  sequenceDetails.append(el("summary", "Развёрнутые шаги"), sequence);
  if (report.steps.length > 60) sequenceDetails.append(el("p", "Показаны первые 60 шагов. Полная развёртка в свойствах JSON и экспорта.", "hint"));
  $("proc-feedback").append(sequenceDetails);
  title.focus();
}

$("proc-list").addEventListener("click", async event => {
  const button = event.target.closest("button[data-open]");
  if (!button) return;
  if (!await mayReplaceProcedure()) return;
  action(async () => {
    setProcedure(await api.procedure(button.dataset.open));
    $("procedure-library-window").hidePopover();
    $("proc-feedback").replaceChildren();
    $("proc-title").focus();
  });
});

function placementStatus(text, undo = false) {
  $("step-placement-status").textContent = text;
  if ($("undo-step-placement")) $("undo-step-placement").hidden = !undo;
}

function focusStep(step, action = "edit") {
  const key = stepKey(step);
  const candidate = [...$("step-tree").querySelectorAll(`button[data-action="${action}"][data-key="${key}"]`)]
    .find(button => !button.closest("[hidden], details:not([open])") && button.getClientRects().length);
  if (candidate) candidate.focus();
  else if (action !== "edit") focusStep(step);
  else $("create-step").focus();
}

function discardStepEditor() {
  const restore = editorReturn;
  resetStepEditor();
  updateStepSelection();
  if (restore) focusStep(restore.step, restore.action);
  else $("create-step").focus();
}

function insertStep(step, target = insertion) {
  const { owner, before, after } = target || {};
  const group = owner && findStep(stepKey(owner));
  if (owner && !group) throw new Error("Выберите место добавления ещё раз.");
  if (!acceptsGroupAction(owner, step.op)) throw new Error("Для этого блока выберите совместимое действие.");
  const list = owner ? owner.steps : procedure.steps;
  const anchor = before || after;
  const anchorIndex = anchor ? list.indexOf(anchor) : -1;
  if (anchor && anchorIndex === -1) throw new Error("Выберите место добавления ещё раз.");
  const next = [...list];
  next.splice(anchor ? anchorIndex + Number(Boolean(after)) : list.length, 0, step);
  applyOrders([{ list, owner, next }]);
  if (owner) openGroups.add(owner);
}

function finishStepEdit(stage = false) {
  try {
    const formStep = buildStep();
    const changed = editing || formStep;
    let message;
    if (editing) {
      editStepInPlace(formStep);
      message = "Шаг обновлён.";
    } else if (stage) {
      drafts.push(formStep);
      message = "Шаг готов к размещению.";
    } else {
      insertStep(formStep);
      message = "Шаг добавлен.";
    }
    lastMove = null;
    resetStepEditor();
    renderSteps();
    placementStatus(message);
    focusStep(changed, !stage && isGroup(changed) && !changed.steps?.length ? "add-inside" : "edit");
  } catch (error) { showEditorFeedback(error.message); }
}

function cancelPlacement(message) {
  const previous = moving?.step;
  moving = null;
  for (const slot of $("step-tree").querySelectorAll("[data-drop-owner]")) {
    slot.hidden = true;
    slot.classList.remove("procedure-drop-target");
  }
  for (const surface of $("step-tree").querySelectorAll(".procedure-group-hover")) surface.classList.remove("procedure-group-hover");
  $("step-tree").querySelector(".procedure-moving")?.classList.remove("procedure-moving");
  $("step-tree").classList.remove("procedure-insertion-active");
  syncGroupVisibility();
  if (previous || message) placementStatus(message || "", Boolean(lastMove));
  if (message && previous) focusStep(previous);
}

function destination(slot) {
  const owner = slot.dataset.dropOwner === "root" ? null : findStep(slot.dataset.dropOwner)?.step;
  if (slot.dataset.dropOwner !== "root" && !owner) return null;
  const list = owner ? owner.steps : procedure.steps;
  const index = slot.dataset.dropBefore ? list.findIndex(step => stepKey(step) === slot.dataset.dropBefore) : list.length;
  return index < 0 ? null : { list, index, owner };
}

function slotForDrop(target) {
  const slot = target.closest("[data-drop-owner]");
  if (slot) return slot;
  const surface = target.closest(".procedure-group-head, .procedure-group-empty, .procedure-group-tail");
  const group = surface?.closest("[data-step-key]");
  if (!group) return null;
  return group.querySelector(`:scope > .procedure-group-content > [data-drop-owner="${group.dataset.stepKey}"][data-drop-before=""]`);
}

function startPlacement(location, drag = false) {
  cancelPlacement();
  moving = location;
  $("step-tree").classList.add("procedure-insertion-active");
  const slots = [...$("step-tree").querySelectorAll("[data-drop-owner]")];
  for (const slot of slots) {
    const target = destination(slot);
    slot.hidden = !target || target.owner === location.step
      || !acceptsGroupAction(target.owner, location.step.op, location.step)
      || Boolean(target.owner && hasStep(location.step.steps || [], child => child === target.owner));
    slot.classList.toggle("procedure-drop-drag", drag);
  }
  const item = $("step-tree").querySelector(`[data-step-key="${stepKey(location.step)}"]`);
  item?.classList.add("procedure-moving");
  syncGroupVisibility();
  placementStatus(drag ? "Отпустите шаг на линии вставки." : "Выберите место вставки. Escape отменяет перемещение.");
  if (!drag) slots.find(slot => !slot.hidden)?.querySelector("button").focus();
}

function applyOrders(orders) {
  const matrixUpdates = new Map();
  for (const { list, owner, next } of orders) {
    if (owner?.op !== "parallel") continue;
    const loop = findStep(stepKey(owner))?.owner;
    if (loop?.op === "repeat_inline") {
      const state = { ...loop, ...matrixUpdates.get(loop) };
      matrixUpdates.set(loop, remapParallelMatrixPaths(state, owner, list, next));
    }
  }
  for (const { list, owner, next } of orders) {
    if (owner?.op === "repeat_inline") {
      const state = { ...owner, ...matrixUpdates.get(owner) };
      matrixUpdates.set(owner, remapRepeatMatrixPaths(state, list, next));
    }
  }
  for (const { list, next } of orders) list.splice(0, list.length, ...next);
  for (const [loop, matrix] of matrixUpdates) {
    for (const key of ["overrides", "ramps"]) {
      if (Object.keys(matrix[key] || {}).length) loop[key] = matrix[key];
      else delete loop[key];
    }
  }
}

function moveStep(source, target) {
  if (!acceptsGroupAction(target.owner, source.step.op, source.step)) throw new Error("Для этого блока выберите совместимое действие.");
  if (source.list === target.list) {
    const next = [...source.list];
    next.splice(source.index, 1);
    next.splice(target.index - (target.index > source.index ? 1 : 0), 0, source.step);
    applyOrders([{ ...source, next }]);
  } else {
    const next = [...target.list];
    next.splice(target.index, 0, source.step);
    applyOrders([{ ...source, next: source.list.filter(step => step !== source.step) }, { ...target, next }]);
  }
}

function placeStep(slot) {
  if (!moving || slot.hidden || busy || running) return;
  const source = moving;
  const target = destination(slot);
  if (!target) return;
  finishPlacement(source, target);
}

function finishPlacement(source, target) {
  try {
    moveStep(source, target);
    lastMove = source;
    if (target.owner) openGroups.add(target.owner);
    cancelPlacement();
    closeMatrix();
    renderSteps();
    focusStep(source.step);
    placementStatus(target.owner ? `«${stepName(source.step)}» добавлен в «${stepName(target.owner)}».` : `«${stepName(source.step)}» размещён.`, true);
  } catch (error) {
    cancelPlacement(error.message);
  }
}

function editStepInPlace(next) {
  const location = findStep(stepKey(editing));
  if (!location) throw new Error("Шаг больше не найден в процедуре.");
  let loop = location.owner;
  let address = `${location.index + 1}`;
  if (loop?.op === "parallel") {
    const parent = findStep(stepKey(loop));
    loop = parent?.owner;
    address = `${(parent?.index ?? 0) + 1}.steps.${address}`;
  }
  if (loop?.op === "repeat_inline") {
    const paths = [...Object.keys(loop.ramps || {}), ...Object.values(loop.overrides || {}).flatMap(Object.keys)];
    for (const path of paths) {
      if (!path.startsWith(`${address}.`)) continue;
      let value = next;
      for (const segment of path.slice(address.length + 1).split(".")) {
        const key = Array.isArray(value) ? Number(segment) - 1 : segment;
        value = value && Object.hasOwn(value, key) ? value[key] : undefined;
      }
      if (next.op !== editing.op || value == null) throw new Error("Этот параметр меняется по повторам. Сначала уберите настройку из матрицы цикла.");
    }
  }
  for (const key of Object.keys(editing)) delete editing[key];
  Object.assign(editing, next);
}

$("step-tree").addEventListener("click", async event => {
  if (busy || running) return;
  const slot = event.target.closest("[data-drop-owner]");
  if (slot) { placeStep(slot); return; }
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const location = findStep(button.dataset.key);
  if (!location) return;
  const { step, list, index } = location;
  const what = button.dataset.action;
  button.closest("details.procedure-step-menu")?.removeAttribute("open");
  cancelPlacement();
  if (what === "fold") {
    if (openGroups.has(step)) openGroups.delete(step); else openGroups.add(step);
    syncGroupVisibility();
    return;
  }
  if (what === "edit" || what === "cycle") {
    if (!Object.hasOwn(opNames, step.op)) { show("Для этого действия используйте редактор YAML или JSON."); return; }
    openStepEditor(step, null, { step, action: what });
    if (what === "edit" && editing === step && isRepeat(step) && !matrixButton.hidden && !editorDirty) void openRepeatMatrix();
    return;
  }
  if (what === "add-inside") {
    openStepEditor(null, { owner: step }, { step, action: "add-inside" });
    return;
  }
  if (what === "add-before" || what === "add-after") {
    openStepEditor(null, { owner: location.owner, [what === "add-before" ? "before" : "after"]: step }, { step, action: "edit" });
    return;
  }
  if (editorDirty) { show("Сначала примените или отмените текущее изменение шага."); return; }
  if (what === "run") {
    if (!await confirmAction(`Выполнить шаг ${index + 1} на подключённом аппарате?\n\n${describeStep(step)}`, "Выполнить шаг") || busy || running) return;
    action(async () => { await saveCurrent(); const report = await api.runProcedureStep(procedure.name, index + 1, parseParameters()); show(report, "Шаг завершён. Проверьте фактическое положение на установке."); await refreshStatus(); });
    return;
  }
  if (what === "move") { startPlacement(location); return; }
  if (what === "place-root") {
    finishPlacement(location, { list: procedure.steps, owner: null, index: procedure.steps.length });
    return;
  }
  try {
    if (what === "group-next") {
      const following = list[index + 1];
      if (!parallelActions.has(step.op) || !acceptsGroupAction({ op: "parallel", steps: [step] }, following?.op)) return;
      const group = { op: "parallel", steps: [step, following] };
      const next = [...list];
      next.splice(index, 2, group);
      applyOrders([{ ...location, next }]);
      lastMove = null;
      placementStatus("");
      openStepEditor(group);
      return;
    }
    if (what === "copy") drafts.push(structuredClone(step));
    if (what === "remove") {
      applyOrders([{ ...location, next: list.filter(item => item !== step) }]);
      if (editing === step || hasStep(step.steps || [], child => child === editing)) resetStepEditor();
    }
    lastMove = null;
    closeMatrix();
    renderSteps();
    placementStatus(what === "copy" ? "Копия готова к размещению." : "");
  } catch (error) { placementStatus(error.message); }
});

$("step-tree").addEventListener("dragstart", event => {
  const button = event.target.closest("button[data-action='edit']");
  if (!button) return;
  if (busy || running || editorDirty) { event.preventDefault(); return; }
  const location = findStep(button.dataset.key);
  if (!location) { event.preventDefault(); return; }
  event.dataTransfer.setData("text/plain", button.dataset.key);
  event.dataTransfer.effectAllowed = "move";
  startPlacement(location, true);
});
$("step-tree").addEventListener("dragover", event => {
  const slot = slotForDrop(event.target);
  if (!moving || !slot || slot.hidden) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "move";
  slot.classList.add("procedure-drop-target");
  const surface = event.target.closest(".procedure-group-empty, .procedure-group-tail");
  if (surface) surface.classList.add("procedure-group-hover");
});
$("step-tree").addEventListener("dragleave", event => {
  const slot = slotForDrop(event.target);
  if (slot && slot !== (event.relatedTarget instanceof Element ? slotForDrop(event.relatedTarget) : null)) slot.classList.remove("procedure-drop-target");
  const surface = event.target.closest(".procedure-group-empty, .procedure-group-tail");
  if (surface && !surface.contains(event.relatedTarget)) surface.classList.remove("procedure-group-hover");
});
$("step-tree").addEventListener("drop", event => {
  const slot = slotForDrop(event.target);
  if (!moving || !slot || slot.hidden) return;
  event.preventDefault();
  placeStep(slot);
});
$("step-tree").addEventListener("dragend", () => { if (moving) cancelPlacement("Перемещение отменено."); });
$("step-tree").addEventListener("keydown", event => {
  if (event.key !== "Escape" || event.defaultPrevented) return;
  if (moving) {
    event.preventDefault();
    cancelPlacement("Перемещение отменено.");
  } else if (!$("loop-matrix").hidden) {
    event.preventDefault();
    closeMatrixAndFocus();
  } else if ($("step-editor").contains(event.target) && !$("step-editor").hidden) {
    event.preventDefault();
    if (editorDirty) showEditorFeedback("Примените изменения или нажмите «Отменить».");
    else discardStepEditor();
  }
});

$("undo-step-placement")?.addEventListener("click", () => {
  if (!lastMove || editorDirty || busy || running) return;
  const current = findStep(stepKey(lastMove.step));
  if (!current) return;
  try {
    const target = { ...lastMove, index: lastMove.index + (current.list === lastMove.list && current.index < lastMove.index ? 1 : 0) };
    moveStep(current, target);
    if (target.owner) openGroups.add(target.owner);
    lastMove = null;
    closeMatrix();
    renderSteps();
    focusStep(current.step);
    placementStatus("Перемещение отменено.");
  } catch (error) { placementStatus(error.message); }
});

$("create-step").addEventListener("click", () => { cancelPlacement(); openStepEditor(); });
$("create-parallel-block").addEventListener("click", () => {
  if (busy || running) return;
  if (editorDirty) { showEditorFeedback("Сначала примените или отмените текущее изменение шага."); return; }
  cancelPlacement();
  const group = { op: "parallel", steps: [] };
  insertStep(group, { owner: null });
  lastMove = null;
  placementStatus("");
  openStepEditor(null, { owner: group }, { step: group, action: "add-inside" });
});
try { $("procedure-layout-mode").value = ["compact", "tree", "canvas"].find(mode => mode === localStorage.getItem("flowengine.procedureView")) || "canvas"; } catch (_) { }
$("procedure-layout-mode").addEventListener("change", () => {
  try { localStorage.setItem("flowengine.procedureView", $("procedure-layout-mode").value); } catch (_) { }
  syncGroupVisibility();
});
$("step-editor").addEventListener("input", event => {
  if (event.target.id === "step-run-times") return;
  editorDirty = true;
  showEditorFeedback();
  closeMatrix();
  updateButtons();
});
$("add-step").addEventListener("click", () => finishStepEdit());
$("stage-step").addEventListener("click", () => finishStepEdit(true));
function closeMatrixAndFocus() {
  closeMatrix();
  matrixButton.focus();
}

function renderMatrixNotice(container, message) {
  const heading = el("h3", "Параметры по повторам");
  const back = el("button", "К настройкам цикла");
  back.type = "button";
  back.addEventListener("click", closeMatrixAndFocus);
  container.replaceChildren(heading, el("p", message), back);
}

async function openRepeatMatrix() {
  if (editorDirty) { show("Сначала примените параметры цикла."); return; }
  if (!isRepeat(editing) || busy || running) return;
  const step = editing;
  const token = ++matrixLoad;
  const container = $("loop-matrix");
  container.hidden = false;
  container.tabIndex = -1;
  container.focus();
  try {
    let parameters = parseParameters();
    let matrixStep = step;
    let onChange = syncEditor;
    if (step.op === "repeat") {
      renderMatrixNotice(container, "Загружаем шаги цикла…");
      const source = await request(`/api/procedures/${encodeURIComponent(step.procedure)}/matrix-source`);
      if (token !== matrixLoad || editing !== step) return;
      if (step.source_revision !== source.revision && hasRepeatSettings(step)) {
        renderMatrixNotice(container, "Исходная процедура изменилась. Сбросьте прежние правки, чтобы настроить текущие шаги.");
        const reset = el("button", "Сбросить правки повторов");
        reset.type = "button";
        reset.addEventListener("click", async () => {
          if (busy || running || !await confirmAction("Удалить значения и правила, заданные по повторам этого цикла?", "Сбросить") || busy || running) return;
          for (const key of ["overrides", "ramps", "source_revision"]) delete step[key];
          syncEditor();
          void openRepeatMatrix();
        });
        container.append(reset);
        return;
      }
      const times = resolveParameter(step.times, parameters);
      const childParameters = Object.fromEntries(Object.entries(source.parameters || {}).map(([name, definition]) => [
        name, Object.hasOwn(step.parameters || {}, name) ? resolveParameter(step.parameters[name], parameters) : definition.default,
      ]));
      parameters = childParameters;
      matrixStep = { times, steps: source.steps, overrides: step.overrides || {}, ramps: step.ramps || {} };
      onChange = () => {
        for (const key of ["overrides", "ramps"]) {
          if (Object.keys(matrixStep[key] || {}).length) step[key] = matrixStep[key];
          else delete step[key];
        }
        if (hasRepeatSettings(step)) step.source_revision = source.revision;
        else delete step.source_revision;
        syncEditor();
      };
    }
    renderRepeatMatrix(container, matrixStep, {
      parameters,
      unitForField: (owner, parts, values) => {
        const axis = resolveParameter(owner.axis, values);
        if (parts[0] === "feedrate") return owner.op === "set_valve" ? "ед/мин" : speedUnit(axis, resolveParameter(owner.speed_units, values));
        if (parts[0] === "axes" && parts.at(-1) === "feedrate") return speedUnit(parts[1], resolveParameter(owner.axes[parts[1]].speed_units, values));
        if (parts[0] === "acceleration") return axisUnit(axis) + "/с²";
        if (parts[0] === "axis_feedrates") return speedUnit(parts[1], owner.speed_units);
        if (["by", "to"].includes(parts[0])) return owner.units === "steps" ? "STEP" : axisUnit(axis);
        return "";
      },
      describeStep: step => step.title || opNames[step.op] || step.op,
      onClose: closeMatrixAndFocus,
      onChange,
      isLocked: () => busy || running,
    });
    (container.querySelector(".repeat-matrix-toolbar input") || container.querySelector("button"))?.focus();
  } catch (error) {
    if (token === matrixLoad) renderMatrixNotice(container, error.message);
  }
}

matrixButton.addEventListener("click", openRepeatMatrix);
$("cancel-step-edit").addEventListener("click", () => {
  discardStepEditor();
});
$("step-op").addEventListener("change", () => {
  renderStepFields();
  editorDirty = Boolean(editing || $("step-op").value);
  showEditorFeedback();
  updateButtons();
});
$("proc-draft").addEventListener("change", syncEditor);
$("new-proc").addEventListener("click", async () => {
  if (!await mayReplaceProcedure()) return;
  const draft = emptyProcedure();
  let index = 1;
  while (knownProcedures.some(item => item.name === draft.name)) draft.name = `new_procedure_${index++}`;
  setProcedure(draft, false);
  $("proc-feedback").replaceChildren();
  $("proc-title").focus();
});
$("copy-proc").addEventListener("click", () => {
  if (pendingStep()) { show("Примените изменения шага и разместите созданные шаги в процедуре."); return; }
  syncHeader(); const p = structuredClone(procedure); const base = p.name.slice(0, 52); let i = 1;
  do { p.name = `${base}_copy_${i++}`; } while (knownProcedures.some(v => v.name === p.name));
  p.title = `${p.title || procedure.name} — копия`; p.draft = true; setProcedure(p, false); show("Копия создана в редакторе. Сохраните её с новым именем.");
});
$("save-proc").addEventListener("click", () => action(async () => show(await saveCurrent(), "Процедура сохранена.")));
$("save-run-defaults").addEventListener("click", () => action(async () => {
  const values = parseParameters();
  for (const [name, value] of Object.entries(values)) {
    if (!(name in procedure.parameters)) throw new Error(`Неизвестный параметр ${name}`);
    procedure.parameters[name].default = value;
  }
  await saveCurrent();
  show("Параметры сохранены как значения по умолчанию.");
}));
$("preview-proc").addEventListener("click", () => action(async () => { await saveCurrent(); previewReport(await api.previewProcedure(procedure.name, parseParameters(), $("proc-park-after").checked)); }));
$("reload-procs").addEventListener("click", () => action(reload));
$("apply-json").addEventListener("click", () => { try { setProcedure(JSON.parse($("proc-detail").value), false); show("JSON применён в редакторе. Сохраните для проверки формата."); } catch (error) { show(error.message); } });
$("export-proc").addEventListener("click", () => {
  syncHeader();
  const url = URL.createObjectURL(new Blob([JSON.stringify(procedure, null, 2)], { type: "application/json" }));
  const link = el("a"); link.href = url; link.download = `${procedure.name.replace(/[^A-Za-z0-9_-]/g, "_")}.json`; link.click(); URL.revokeObjectURL(url);
});
$("run-proc").addEventListener("click", () => {
  action(async () => {
    await saveCurrent();
    const parkAfter = $("proc-park-after").checked;
    $("proc-action-status").textContent = "";
    const report = await api.previewProcedure(procedure.name, parseParameters(), parkAfter);
    if (report.execution_issues.length || report.readiness_issues?.length) {
      $("proc-action-status").textContent = (report.execution_issues[0] || report.readiness_issues[0]);
      previewReport(report);
      return;
    }
    const state = await api.state();
    if (state.state !== "connected_idle") { show(`Аппарат занят или не подключён: ${state.detail || state.state}`); return; }
    if (procedure.draft) { $("proc-draft").checked = false; await saveCurrent(); }
    show(await api.runProcedure(procedure.name, parseParameters(), parkAfter), "Процедура запущена."); await refreshStatus();
  });
});
$("abort-proc").addEventListener("click", async () => {
  stopPending = true;
  updateButtons();
  const status = $("proc-action-status");
  status.textContent = "Отправляем остановку…";
  try {
    const result = await api.abortProcedure();
    status.textContent = result.stop_sent
      ? "M410 отправлен. Проверьте остановку установки. Перед продолжением восстановите привязку."
      : "M410 не отправлен. Остановите установку физически.";
    await refreshStatus();
  } catch {
    status.textContent = "Нет подтверждения отправки. Остановите установку физически.";
  } finally {
    stopPending = false;
    updateButtons();
  }
});

async function refreshStatus() {
  try {
    const wasRunning = running;
    activeStatus = await api.procedureStatus(); running = activeStatus.running;
    const activeStep = String(activeStatus.step_path || activeStatus.step || "").replace(/\brepeat (\d+)\/(\d+)\b/g, "повтор $1 из $2");
    const status = activeStatus.error ? `Ошибка: ${activeStatus.error}` : running ? `Выполняется ${activeStatus.name} · ${activeStep}` : activeStatus.name ? `Завершено: ${activeStatus.name}${activeStatus.results?.some(step => step.op === "park") ? " · узлы припаркованы" : ""}` : "";
    if ($("proc-status").textContent !== status) $("proc-status").textContent = status;
    if (wasRunning !== running) updateButtons();
  } catch { $("proc-status").textContent = "Нет связи с сервером"; }
}

async function init() {
  updateButtons();
  try {
    hardware = await api.config();
    await reload();
    const requested = new URL(window.location.href).searchParams.get("procedure");
    let remembered = null;
    try { remembered = localStorage.getItem("flowengine.procedure"); } catch (_) { }
    const selected = knownProcedures.find(p => p.name === requested && p.ok)
      || (!requested && knownProcedures.find(p => p.name === remembered && p.ok));
    if (requested && !selected) {
      setProcedure(emptyProcedure(), false);
      show(`Процедура «${requested}» не найдена. Выберите её из списка слева.`);
    } else {
      const initial = selected;
      setProcedure(initial ? await api.procedure(initial.name) : emptyProcedure(), Boolean(initial));
    }
    await refreshStatus();
  } catch (error) { show(`Не удалось загрузить конструктор: ${error.message}`); }
  finally { busy = false; updateButtons(); }
}
init();
let polling = false;
setInterval(async () => {
  if (document.hidden || polling) return;
  polling = true;
  try { await refreshStatus(); } finally { polling = false; }
}, 1000);
