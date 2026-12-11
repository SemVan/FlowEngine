import {api, request} from "./api.js?v=3";
const $ = id => document.getElementById(id);
const source = $("yaml-source"), status = $("yaml-status"), kind = $("yaml-kind"), name = $("yaml-name");
const buffers = new Map();
let current = null, revision = "", dirty = false, busy = false, file = "", local = false;
let folderRoot = "";
const directory = $("yaml-directory");
const key = () => `${kind.value}/${name.value}`;
function numbers() { $("yaml-numbers").textContent = Array.from({length:source.value.split("\n").length}, (_, i) => i + 1).join("\n"); }
function stash() { if (current) buffers.set(current, {text:source.value, revision, dirty, file, local}); }
async function action(fn) {
  if (busy) return; busy = true;
  const controls = document.querySelectorAll('.yaml-workspace button, .yaml-workspace select');
  controls.forEach(control => { control.disabled = true; });
  try { await fn(); } catch (error) { status.textContent = `Не сохранено: ${error.message}`; }
  finally { busy = false; controls.forEach(control => { control.disabled = false; }); updateFileControls(); }
}
async function open(reload = false) {
  stash(); current = key();
  const data = !reload && buffers.get(current) || await request(`/api/config/text/${current}`);
  source.value = data.text; revision = data.revision; dirty = Boolean(data.dirty);
  file = name.selectedOptions[0].textContent; local = data.local; numbers();
  status.textContent = dirty ? "Есть несохранённый текст в этом окне." : `Открыт ${file}${local ? "" : " · встроенный файл, сохранение создаст локальную копию"}`;
  const url = new URL(location.href); url.searchParams.set("kind", kind.value); url.searchParams.set("name", name.value); history.replaceState(null, "", url);
}
async function list(preferred, reload = false) {
  const rows = await (kind.value === "profiles" ? api.profiles() : kind.value === "procedures" ? api.procedures() : api.racks());
  name.replaceChildren(...rows.filter(row => row.ok).map(row => { const option = document.createElement("option"); option.value = row.name; option.textContent = row.file || row.name + ".yaml"; return option; }));
  if ([...name.options].some(option => option.value === preferred)) name.value = preferred;
  if (name.options.length) await open(reload);
  else { stash(); current = null; file = ""; local = false; dirty = false; source.value = ""; numbers(); status.textContent = "Здесь пока нет сохранённых YAML."; }
  await loadFolders(file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '');
}
async function save(apply = false) {
  if (!current) throw new Error("Сначала выберите файл");
  const data = await request(`/api/config/text/${current}`, {method:"PUT", headers:{"Content-Type":"application/json"}, body:JSON.stringify({text:source.value, revision})});
  source.value = data.text; revision = data.revision; dirty = false; file = data.file; local = data.local; stash(); numbers();
  status.textContent = "Сохранено. Для изменения активного профиля нажмите «Сохранить и применить».";
  if (apply) {
    if (kind.value !== "profiles") { status.textContent = "Сохранено. Новая версия будет использована при следующем запуске процедуры/плана."; return; }
    const result = await request(`/api/config/editor/apply/${encodeURIComponent(name.value)}`, {method:"POST"});
    status.textContent = result.references_preserved ? "Сохранено и применено. Найденные нули сохранены, команды настройки плате не отправлялись." : "Применено. Состояние привязки смотрите в основном окне.";
  }
}
function updateFileControls() {
  $("yaml-move-file").disabled = busy || !current || !local;
  $("yaml-export-file").disabled = busy || !current;
  $("yaml-save").disabled = busy || !current;
  $("yaml-apply").disabled = busy || !current;
  const separator = folderRoot.includes("\\") ? "\\" : "/";
  $("yaml-folder-path").value = [folderRoot, ...directory.value.split("/").filter(Boolean)].join(separator);
}

async function loadFolders(preferred) {
  const result = await request(`/api/config/files/${kind.value}`);
  folderRoot = result.root;
  directory.replaceChildren(...result.folders.map(folder => {
    const option = document.createElement("option");
    option.value = folder;
    option.textContent = folder || "Корень раздела";
    return option;
  }));
  if (result.folders.includes(preferred)) directory.value = preferred;
  updateFileControls();
}

function fileAction(operation, payload) {
  return request(`/api/config/files/${kind.value}/${operation}`, {
    method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(payload),
  });
}

async function createYaml(text, suggestedName) {
  const newName = $("yaml-new-name").value.trim() || suggestedName;
  if (!newName) throw new Error("Укажите имя нового YAML");
  const result = await fileAction("create", {name: newName, folder: directory.value, text});
  await list(result.name);
  $("yaml-new-name").value = "";
  status.textContent = `Создан ${result.file}`;
}

$("yaml-copy-path").addEventListener("click", () => action(async () => {
  const path = $("yaml-folder-path");
  await navigator.clipboard.writeText(path.value);
  status.textContent = "Путь скопирован. Вставьте его в адресную строку Проводника.";
}));
directory.addEventListener("change", updateFileControls);
$("yaml-new-folder").addEventListener("click", () => action(async () => {
  const name = window.prompt("Имя новой папки");
  if (!name?.trim()) return;
  const folder = [directory.value, name.trim()].filter(Boolean).join("/");
  const result = await fileAction("folder", {folder});
  await loadFolders(result.folder);
  status.textContent = `Создана папка ${result.folder}`;
}));
$("yaml-move-file").addEventListener("click", () => action(async () => {
  const result = await fileAction("move", {name: name.value, folder: directory.value});
  file = result.file;
  await list(name.value);
  status.textContent = `Файл находится в ${result.file}`;
}));
$("yaml-new-file").addEventListener("click", () => action(async () => {
  const templates = {
    procedures: "name: new_procedure\ndraft: true\nsteps: []",
    racks: "name: new_rack\nrows: 1\ncolumns: 1\nrow_pitch: 1\ncolumn_pitch: 1",
  };
  const text = kind.value === "profiles"
    ? source.value || JSON.stringify(await request("/api/config/default-profile"), null, 2)
    : templates[kind.value];
  await createYaml(text);
}));
$("yaml-import-file").addEventListener("click", () => $("yaml-import-input").click());
$("yaml-import-input").addEventListener("change", event => action(async () => {
  const selected = event.target.files[0];
  if (!selected) return;
  event.target.value = "";
  await createYaml(await selected.text(), selected.name.replace(/\.ya?ml$/i, ""));
}));
$("yaml-export-file").addEventListener("click", () => {
  const url = URL.createObjectURL(new Blob([source.value], {type: "application/yaml"}));
  const link = document.createElement("a");
  link.download = name.value + ".yaml";
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

source.addEventListener("input", () => { dirty = true; numbers(); status.textContent = "Изменения в тексте ещё не сохранены · Ctrl+S"; });
source.addEventListener("scroll", () => { $("yaml-numbers").scrollTop = source.scrollTop; });
source.addEventListener("keydown", event => { if (event.key === "Tab") { event.preventDefault(); const start = source.selectionStart; source.setRangeText("  ", start, source.selectionEnd, "end"); source.dispatchEvent(new Event("input")); } });
document.addEventListener("keydown", event => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") { event.preventDefault(); action(() => save()); } });
$("yaml-save").addEventListener("click", () => action(() => save()));
$("yaml-apply").addEventListener("click", () => action(() => save(true)));
$("yaml-reload").addEventListener("click", () => action(() => list(name.value, !dirty)));
$("yaml-focus").addEventListener("click", () => document.body.classList.toggle("editor-focus"));
name.addEventListener("change", () => action(async () => {
  await open();
  directory.value = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '';
}));
kind.addEventListener("change", () => action(() => list()));
await action(async () => {
  const state = await api.state(); const url = new URL(location.href);
  if ([...kind.options].some(option => option.value === url.searchParams.get("kind"))) kind.value = url.searchParams.get("kind");
  await list(url.searchParams.get("name") || state.profile);
});
