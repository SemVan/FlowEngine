// Bootstraps the store, opens WS, wires panels that exist on the current page.

import { createStore } from "./store.js";
import { connectWs } from "./ws.js";
import { api } from "./api.js?v=2";
import { mountJog } from "./panels/jog.js";
import { mountStatusBadge } from "./panels/status.js";
import { mountLog } from "./panels/log.js";
import "./panels/workbench.js";

const store = createStore({
  controllerState: "unknown",
  controllerDetail: "",
  positions: {},
  endstops: {},
  log: [],
  wsConnected: false,
  queueDepth: 0,
  motionEnabled: false,
  homed: {},
  calibrated: {},
  referenceStatus: {},
  referenceCounts: {},
  referenceSides: {},
  port: null,
  baud: null,
});

connectWs(store);
mountStatusBadge(store);
mountLog(store);

const jogTbody = document.getElementById("jog-tbody");
if (jogTbody) mountJog(store, jogTbody, document.querySelector(".jog-panel"));

const abortBtn = document.getElementById("abort-btn");
abortBtn?.addEventListener("click", async () => {
  abortBtn.disabled = true;
  const status = document.getElementById("stop-status");
  status.textContent = "Отправляем остановку…";
  try {
    const result = await api.stop();
    status.textContent = result.stop_sent
      ? "M410 отправлен. Проверьте остановку установки."
      : "M410 не отправлен. Остановите установку физически.";
  } catch {
    status.textContent = "Нет подтверждения отправки. Остановите установку физически.";
  }
  finally { abortBtn.disabled = false; }
});

// Surface an initial state snapshot so the UI paints even before the first WS message.
api.state().then((s) => {
  store.set({
    controllerState: s.state,
    controllerDetail: s.detail,
    positions: s.positions,
    queueDepth: s.queue_depth,
    motionEnabled: s.motion_enabled,
    homed: s.homed || {},
    calibrated: s.calibrated || {},
    referenceStatus: s.reference_status || {},
    referenceCounts: s.reference_counts || {},
    referenceSides: s.reference_sides || {},
    transport: s.transport,
    port: s.port,
    baud: s.baud,
  });
}).catch(() => {});
