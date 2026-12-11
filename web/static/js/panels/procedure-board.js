export function createProcedureBoard(currentProcedure) {
  const get = id => document.getElementById(id);
  const view = get("board-view");
  const space = get("board-space");
  const links = get("board-links");
  const list = get("proc-steps");
  const positions = new Map();
  const origin = 4096;
  let centerOnOpen = true;
  let spaceHeld = false;
  let active = false;
  let scale = 1;
  let gesture;
  let frame;
  let restored = [];
  let suppressClick = false;
  const identity = step => JSON.stringify([step.op, step.name, step.axis, step.title]);
  function remember() {
    const { name, steps } = currentProcedure();
    if (!name) return;
    const rows = [...list.children].filter(row => row.dataset.stepKey);
    if (rows.length !== steps.length) return;
    const entries = rows.map((row, i) => [identity(steps[i]), positions.get(row.dataset.stepKey) || null]);
    try { localStorage.setItem("flowengine.board." + name, JSON.stringify(entries)); } catch (_) {}
  }
  function restore() {
    const { name } = currentProcedure();
    try {
      const saved = name && JSON.parse(localStorage.getItem("flowengine.board." + name));
      restored = Array.isArray(saved) ? saved : [];
    } catch (_) { restored = []; }
  }

  function layout() {
    if (!active) return;
    let width = 340;
    let height = 300;
    let previous;
    const nodes = [...list.children].filter(item => item.dataset.stepKey);
    const dimensions = nodes.map(node => ({ height: node.offsetHeight, width: node.offsetWidth }));
    for (const [index, node] of nodes.entries()) {
      const key = node.dataset.stepKey;
      const pos = positions.get(key) || { x: 30 + index * 352, y: 50 };
      const x = pos.x + origin;
      const top = pos.y + origin;
      node.style.left = x + "px";
      node.style.top = top + "px";
      const slot = node.previousElementSibling;
      if (slot?.classList.contains("procedure-drop-slot")) {
        slot.style.left = x + "px";
        slot.style.top = (top - 36) + "px";
      }
      const inputY = top + dimensions[index].height / 2;
      if (previous) {
        const path = links.children[index - 1] || links.appendChild(document.createElementNS(links.namespaceURI, "path"));
        const bend = Math.max(28, Math.min(240, Math.abs(x - previous.x) * .5 + Math.abs(inputY - previous.y) * .12));
        const start = `M${previous.x} ${previous.y}`;
        if (Math.abs(inputY - previous.y) < 1 && x > previous.x) {
          const gap = x - previous.x;
          const mid = previous.x + gap / 2;
          const crest = inputY - Math.min(12, gap / 6);
          path.setAttribute("d", `${start} C${previous.x + gap / 4} ${previous.y}, ${mid - gap / 4} ${crest}, ${mid} ${crest} S${x - gap / 4} ${inputY}, ${x} ${inputY}`);
        } else {
          path.setAttribute("d", `${start} C${previous.x + bend} ${previous.y}, ${x - bend} ${inputY}, ${x} ${inputY}`);
        }
      }
      previous = { x: x + dimensions[index].width, y: inputY };
      width = Math.max(width, previous.x + 45);
      height = Math.max(height, top + dimensions[index].height + 60);
    }
    const last = list.lastElementChild;
    if (last?.classList.contains("procedure-drop-slot")) {
      last.style.left = (previous ? previous.x - 280 : 30) + "px";
      last.style.top = height - 46 + "px";
    }
    space.style.width = Math.max(origin * 2, width + origin) + "px";
    space.style.height = Math.max(origin * 2, height + origin) + "px";
    while (links.childElementCount > Math.max(0, nodes.length - 1)) links.lastElementChild.remove();
  }

  function schedule() {
    if (frame) return;
    frame = requestAnimationFrame(() => { frame = 0; layout(); });
  }
  const sizes = new ResizeObserver(schedule);
  function fitViewport() {
    if (!active) return;
    const footer = document.querySelector(".logbar");
    const main = view.closest("main");
    main.style.setProperty("--footer-height", footer.offsetHeight + "px");
    const available = innerHeight - (view.getBoundingClientRect().top + scrollY + main.scrollTop) - footer.offsetHeight - 10;
    view.style.setProperty("--board-height", Math.max(280, available) + "px");
  }
  const panels = new ResizeObserver(fitViewport);
  for (const panel of document.querySelectorAll(".logbar,.session-strip,.procedure-workspace-head,.procedure-run-status,.procedure-tree-heading,#proc-feedback,#step-staging,.procedure-placement-feedback")) panels.observe(panel);
  window.addEventListener("resize", fitViewport);
  function show(enabled) {
    active = enabled;
    view.classList.toggle("node-board", enabled);
    get("board-tools").hidden = !enabled;
    links.style.display = enabled ? "block" : "none";
    sizes.disconnect();
    for (const [index, node] of [...list.querySelectorAll(":scope > [data-step-key]")].entries()) {
      const entry = restored[index];
      if (entry?.[0] === identity(currentProcedure().steps[index]) && Number.isFinite(entry[1]?.x) && Number.isFinite(entry[1]?.y)) positions.set(node.dataset.stepKey, entry[1]);
      node.querySelector(":scope > .procedure-step-body .procedure-step-select").draggable = !enabled;
      let handle = node.querySelector(":scope > .node-grip");
      if (!enabled) { handle?.remove(); continue; }
      if (!handle) {
        handle = document.createElement("button");
        handle.type = "button";
        handle.className = "node-grip";
        const order = String(index + 1).padStart(2, "0");
        handle.textContent = "Шаг " + order + (node.dataset.axis ? "  ·  Ось " + node.dataset.axis : "");
        handle.setAttribute("aria-label", "Переместить шаг " + order);
        handle.title = "Перетащите блок по полотну или используйте стрелки";
        node.prepend(handle);
      }
      sizes.observe(node);
    }
    restored = [];
    if (enabled) {
      fitViewport();
      space.style.zoom = scale;
      layout();
      if (centerOnOpen) { frameFirst(); centerOnOpen = false; }
    } else {
      space.removeAttribute("style");
      centerOnOpen = true;
      for (const item of list.children) {
        item.style.removeProperty("left");
        item.style.removeProperty("top");
      }
    }
  }

  function shift(node, x, y) {
    positions.set(node.dataset.stepKey, { x: Math.max(12, x) - origin, y: Math.max(36, y) - origin });
    schedule();
  }
  view.addEventListener("pointerdown", event => {
    if (!active || ![0, 1].includes(event.button) || !event.isPrimary) return;
    const hit = event.target;
    const pan = event.button === 1 || spaceHeld;
    const node = pan ? null : hit.closest("#proc-steps > [data-step-key]");
    if (node && list.inert) return;
    const control = hit.closest("button,details,input,select,.procedure-drop-slot");
    if (!pan && control && !control.matches(".node-grip,.procedure-step-select")) return;
    if (node && hit.closest("[data-step-key]") !== node) return;
    if (pan) event.preventDefault();
    gesture = { node, buttons: event.button === 1 ? 4 : 1, x: event.clientX, y: event.clientY,
      startScrollX: view.scrollLeft, startScrollY: view.scrollTop,
      left: node ? node.offsetLeft : view.scrollLeft, top: node ? node.offsetTop : view.scrollTop };
  });
  view.addEventListener("pointermove", event => {
    if (!gesture || !(event.buttons & gesture.buttons)) return;
    const dx = event.clientX - gesture.x;
    const dy = event.clientY - gesture.y;
    if (!gesture.dragging) {
      if (Math.hypot(dx, dy) < 4) return;
      gesture.dragging = true;
      view.setPointerCapture(event.pointerId);
      gesture.node?.classList.add("board-dragging");
    }
    if (gesture.node) {
      const bounds = view.getBoundingClientRect();
      const edge = (at, low, high) => at > high - 24 ? 16 : at < low + 24 ? -16 : 0;
      view.scrollBy(edge(event.clientX, bounds.left, bounds.right), edge(event.clientY, bounds.top, bounds.bottom));
      shift(gesture.node, gesture.left + (dx + view.scrollLeft - gesture.startScrollX) / scale,
        gesture.top + (dy + view.scrollTop - gesture.startScrollY) / scale);
    }
    else view.scrollTo(gesture.left - dx, gesture.top - dy);
  });
  function finish() {
    if (gesture?.dragging) {
      gesture.node?.classList.remove("board-dragging");
      if (gesture.node) remember();
      suppressClick = true;
      setTimeout(() => { suppressClick = false; }, 0);
    }
    gesture = null;
  }
  window.addEventListener("pointerup", finish);
  view.addEventListener("lostpointercapture", finish);
  window.addEventListener("pointercancel", finish);
  view.addEventListener("click", event => {
    if (suppressClick) { event.stopImmediatePropagation(); event.preventDefault(); }
  }, true);
  view.addEventListener("keydown", event => {
    if (!event.target.matches(".node-grip")) return;
    const delta = { ArrowLeft: [-16,0], ArrowRight: [16,0], ArrowUp: [0,-16], ArrowDown: [0,16] }[event.key];
    if (!delta) return;
    event.preventDefault();
    const node = event.target.parentElement;
    shift(node, node.offsetLeft + delta[0], node.offsetTop + delta[1]);
    remember();
  });
  function zoom(delta, x = view.clientWidth / 2, y = view.clientHeight / 2) {
    const worldX = (view.scrollLeft + x) / scale;
    const worldY = (view.scrollTop + y) / scale;
    scale = Math.min(1.6, Math.max(.001, scale * (delta > 0 ? 1.18 : 1 / 1.18)));
    space.style.zoom = scale;
    view.scrollTo(worldX * scale - x, worldY * scale - y);
    get("board-scale").textContent = Math.round(scale * 100) + "%";
  }
  get("board-in").onclick = () => zoom(0.1);
  get("board-out").onclick = () => zoom(-0.1);
  view.addEventListener("wheel", event => {
    if (!active || !(event.deltaY || event.deltaX)) return;
    event.preventDefault();
    if (event.shiftKey || (event.deltaX && !event.ctrlKey)) {
      view.scrollBy(event.shiftKey ? event.deltaY || event.deltaX : event.deltaX, event.shiftKey ? 0 : event.deltaY);
      return;
    }
    const bounds = view.getBoundingClientRect();
    zoom(event.deltaY < 0 ? 0.1 : -0.1, event.clientX - bounds.left, event.clientY - bounds.top);
  }, { passive: false });
  window.addEventListener("keydown", event => {
    if (!active || event.code !== "Space" || !view.matches(":hover") || event.target.closest("input,textarea,select,[contenteditable=true]")) return;
    if (!event.target.closest("button,summary")) event.preventDefault();
    spaceHeld = true;
  });
  window.addEventListener("keyup", event => { if (event.code === "Space") spaceHeld = false; });
  window.addEventListener("blur", () => { spaceHeld = false; finish(); });
  view.addEventListener("auxclick", event => { if (active && event.button === 1) event.preventDefault(); });
  function frameFirst() {
    const first = list.querySelector(":scope > [data-step-key]");
    view.scrollTo((first ? first.offsetLeft - 30 : origin) * scale, (first ? first.offsetTop - 50 : origin) * scale);
  }
  function reset() { positions.clear(); centerOnOpen = true; }
  function fitAll() {
    const nodes = [...list.querySelectorAll(":scope > [data-step-key]")];
    if (!nodes.length) { frameFirst(); return; }
    const left = Math.min(...nodes.map(n => n.offsetLeft));
    const top = Math.min(...nodes.map(n => n.offsetTop));
    const width = Math.max(...nodes.map(n => n.offsetLeft + n.offsetWidth)) - left;
    const height = Math.max(...nodes.map(n => n.offsetTop + n.offsetHeight)) - top;
    scale = Math.min(1, (view.clientWidth - 44) / width, (view.clientHeight - 84) / height);
    space.style.zoom = scale;
    get("board-scale").textContent = Math.max(0.1, Math.round(scale * 1000) / 10) + "%";
    view.scrollTo((left + width / 2) * scale - view.clientWidth / 2, (top + height / 2) * scale - (view.clientHeight - 40) / 2);
  }
  get("board-home").onclick = fitAll;
  window.addEventListener("keydown", event => {
    if (active && event.key === "Home" && (view.matches(":hover") || view.contains(document.activeElement)) && !document.querySelector(":popover-open") && !event.target.closest("input,select,textarea")) {
      event.preventDefault();
      fitAll();
    }
  });
  get("board-arrange").onclick = () => { reset(); layout(); frameFirst(); centerOnOpen = false; remember(); };
  return { show, reset, restore, remember };
}
