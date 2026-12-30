
const STORAGE_KEYS = {
  apiUrl: "vtt_api_url",
  token: "vtt_token",
  user: "vtt_user",
  campaignId: "vtt_campaign_id",
};

const state = {
  apiUrl: localStorage.getItem(STORAGE_KEYS.apiUrl) || "http://127.0.0.1:8000",
  token: localStorage.getItem(STORAGE_KEYS.token) || "",
  user: JSON.parse(localStorage.getItem(STORAGE_KEYS.user) || "null"),
  campaigns: [],
  users: [],
  campaignId: Number(localStorage.getItem(STORAGE_KEYS.campaignId) || "1"),
  campaign: null,
  pollTimer: null,
  mapImage: null,
  mapImageUrl: "",
  // Canvas camera & interaction
  camX: 0,
  camY: 0,
  zoom: 1,
  fogPaintMode: false,
  draggingTokenId: null,
  panning: false,
  pointers: new Map(),
  lastPinchDist: null,
  dragOffsetX: 0,
  dragOffsetY: 0,
};

const el = (id) => document.getElementById(id);

function setApiUrl(url) {
  state.apiUrl = url.replace(/\/+$/, "");
  localStorage.setItem(STORAGE_KEYS.apiUrl, state.apiUrl);
  el("api-url-input").value = state.apiUrl;
}

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body && !(options.body instanceof FormData)) {
    headers["Content-Type"] = "application/json";
  }
  if (state.token) {
    headers["Authorization"] = `Bearer ${state.token}`;
  }
  const res = await fetch(`${state.apiUrl}${path}`, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || data.detail || `HTTP ${res.status}`);
  }
  return data;
}

function setStatus(online) {
  const pill = el("status-pill");
  pill.textContent = online ? "Online" : "Offline";
  pill.className = `pill ${online ? "pill-ok" : "pill-off"}`;
}

function applyRoleClasses() {
  document.body.classList.toggle("role-gm", state.user?.role === "gm");
}

function showAuth() {
  el("auth-view").classList.remove("hidden");
  el("app-view").classList.add("hidden");
  el("bottom-nav").classList.add("hidden");
  el("btn-logout").classList.add("hidden");
  el("campaign-select").classList.add("hidden");
  stopPolling();
}

function showApp() {
  applyRoleClasses();
  el("auth-view").classList.add("hidden");
  el("app-view").classList.remove("hidden");
  el("bottom-nav").classList.remove("hidden");
  el("btn-logout").classList.remove("hidden");
  el("campaign-select").classList.remove("hidden");
  startPolling();
  refreshAll();
}

function startPolling() {
  stopPolling();
  state.pollTimer = setInterval(() => {
    if (state.token && document.visibilityState === "visible" && !state.draggingTokenId) {
      refreshCampaignState().catch(() => setStatus(false));
    }
  }, 2500);
}

function stopPolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

async function refreshAll() {
  try {
    await api("/health");
    setStatus(true);
    const [campaigns, users] = await Promise.all([api("/campaigns"), api("/users")]);
    state.campaigns = campaigns;
    state.users = users;

    const select = el("campaign-select");
    select.innerHTML = campaigns
      .map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`)
      .join("");
    if (!campaigns.some((c) => c.id === state.campaignId) && campaigns.length) {
      state.campaignId = campaigns[0].id;
    }
    select.value = String(state.campaignId);

    populateOwnerSelects();
    await refreshCampaignState();
  } catch (err) {
    setStatus(false);
    console.warn(err);
  }
}

function populateOwnerSelects() {
  const options = state.users
    .filter((u) => u.role === "player")
    .map((u) => `<option value="${u.id}">${escapeHtml(u.display_name)} (${u.username})</option>`)
    .join("");
  el("token-owner-select").innerHTML = `<option value="">Sem dono (NPC/Monstro)</option>${options}`;
  el("sheet-new-owner").innerHTML = `<option value="">NPC / Sem jogador</option>${options}`;
}

async function refreshCampaignState() {
  if (!state.campaignId) return;
  const camp = await api(`/campaigns/${state.campaignId}/state`);
  setStatus(true);
  state.campaign = camp;

  el("campaign-title").textContent = camp.name;

  const banner = el("notice-banner");
  if (camp.notice) {
    banner.textContent = `Aviso do Mestre: ${camp.notice}`;
    banner.classList.remove("hidden");
  } else {
    banner.classList.add("hidden");
  }

  // Sincroniza imagem do mapa
  if (camp.map_url && camp.map_url !== state.mapImageUrl) {
    state.mapImageUrl = camp.map_url;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      state.mapImage = img;
      drawCanvas();
    };
    img.src = camp.map_url;
  } else if (!camp.map_url) {
    state.mapImage = null;
    state.mapImageUrl = "";
  }

  // Inputs do GM (evita sobrescrever se estiver focado)
  if (document.activeElement !== el("map-url-input")) el("map-url-input").value = camp.map_url || "";
  if (document.activeElement !== el("grid-size-input")) el("grid-size-input").value = camp.grid_size || 56;
  el("fog-enabled-input").checked = Boolean(camp.fog_enabled);

  if (document.activeElement !== el("diary-text")) el("diary-text").value = camp.session_diary || "";
  if (document.activeElement !== el("lore-text")) el("lore-text").value = camp.lore || "";
  if (document.activeElement !== el("gm-secrets-text") && camp.gm_secret_notes !== null) {
    el("gm-secrets-text").value = camp.gm_secret_notes || "";
  }

  renderTokenList();
  renderSheets();
  renderMessages();
  drawCanvas();
}

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&")
    .replaceAll("<", "<")
    .replaceAll(">", ">")
    .replaceAll('"', """);
}

// ---------- Canvas (Pan, Zoom, Grid, Névoa, Tokens) ----------
const canvas = el("map-canvas");
const ctx = canvas.getContext("2d");

function resizeCanvas() {
  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.floor(rect.width * dpr));
  canvas.height = Math.max(1, Math.floor(rect.height * dpr));
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawCanvas();
}

function screenToWorld(sx, sy) {
  return {
    x: (sx - state.camX) / state.zoom,
    y: (sy - state.camY) / state.zoom,
  };
}

function drawCanvas() {
  if (!canvas.width || !canvas.height) return;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.width / dpr;
  const h = canvas.height / dpr;
  const camp = state.campaign;
  const grid = camp?.grid_size || 56;

  ctx.clearRect(0, 0, w, h);
  ctx.save();
  ctx.translate(state.camX, state.camY);
  ctx.scale(state.zoom, state.zoom);

  if (state.mapImage) {
    ctx.drawImage(state.mapImage, 0, 0, 1200, 800);
  } else {
    ctx.fillStyle = "#0e1629";
    ctx.fillRect(0, 0, 1200, 800);
  }

  // Grid
  ctx.strokeStyle = "rgba(148, 163, 184, 0.22)";
  ctx.lineWidth = 1;
  for (let x = 0; x <= 1200; x += grid) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, 800);
    ctx.stroke();
  }
  for (let y = 0; y <= 800; y += grid) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(1200, y);
    ctx.stroke();
  }

  // Tokens
  const tokens = camp?.tokens || [];
  for (const t of tokens) {
    const r = (t.size || 44) / 2;
    ctx.beginPath();
    ctx.arc(t.x, t.y, r, 0, Math.PI * 2);
    ctx.fillStyle = t.color || "#38bdf8";
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = t.is_visible_to_players ? "#ffffff" : "#f59e0b";
    ctx.stroke();

    ctx.fillStyle = "#061324";
    ctx.font = "bold 12px system-ui";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(t.name.slice(0, 10), t.x, t.y);
  }

  // Névoa por célula
  if (camp?.fog_enabled) {
    const fogSet = new Set(camp.fog_cells || []);
    ctx.fillStyle = "rgba(5, 8, 18, 0.78)";
    for (const key of fogSet) {
      const [gx, gy] = key.split(",").map(Number);
      if (Number.isFinite(gx) && Number.isFinite(gy)) {
        ctx.fillRect(gx * grid, gy * grid, grid, grid);
      }
    }
  }

  ctx.restore();
}

function canMoveToken(token) {
  if (!state.user) return false;
  if (state.user.role === "gm") return true;
  return token.owner_user_id === state.user.id;
}

function hitTestToken(wx, wy) {
  const tokens = state.campaign?.tokens || [];
  for (let i = tokens.length - 1; i >= 0; i--) {
    const t = tokens[i];
    const r = (t.size || 44) / 2;
    const dx = wx - t.x;
    const dy = wy - t.y;
    if (dx * dx + dy * dy <= r * r) return t;
  }
  return null;
}

canvas.addEventListener("pointerdown", (e) => {
  canvas.setPointerCapture(e.pointerId);
  state.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  const rect = canvas.getBoundingClientRect();
  const sx = e.clientX - rect.left;
  const sy = e.clientY - rect.top;
  const world = screenToWorld(sx, sy);

  if (state.pointers.size === 2) {
    const pts = [...state.pointers.values()];
    state.lastPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
    state.draggingTokenId = null;
    state.panning = false;
    return;
  }

  if (state.fogPaintMode && state.user?.role === "gm" && state.campaign) {
    const grid = state.campaign.grid_size || 56;
    const gx = Math.floor(world.x / grid);
    const gy = Math.floor(world.y / grid);
    const key = `${gx},${gy}`;
    const cells = new Set(state.campaign.fog_cells || []);
    if (cells.has(key)) cells.delete(key);
    else cells.add(key);
    state.campaign.fog_cells = [...cells];
    drawCanvas();
    api(`/campaigns/${state.campaignId}`, {
      method: "PUT",
      body: JSON.stringify({ fog_cells: state.campaign.fog_cells }),
    }).catch(() => {});
    return;
  }

  const hit = hitTestToken(world.x, world.y);
  if (hit && canMoveToken(hit)) {
    state.draggingTokenId = hit.id;
    state.dragOffsetX = world.x - hit.x;
    state.dragOffsetY = world.y - hit.y;
  } else {
    state.panning = true;
    state.dragOffsetX = e.clientX - state.camX;
    state.dragOffsetY = e.clientY - state.camY;
  }
});

canvas.addEventListener("pointermove", (e) => {
  if (!state.pointers.has(e.pointerId)) return;
  state.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (state.pointers.size === 2) {
    const pts = [...state.pointers.values()];
    const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
    if (state.lastPinchDist) {
      state.zoom = Math.min(2.5, Math.max(0.4, state.zoom * (dist / state.lastPinchDist)));
      drawCanvas();
    }
    state.lastPinchDist = dist;
    return;
  }

  if (state.draggingTokenId && state.campaign) {
    const rect = canvas.getBoundingClientRect();
    const world = screenToWorld(e.clientX - rect.left, e.clientY - rect.top);
    const tok = state.campaign.tokens.find((t) => t.id === state.draggingTokenId);
    if (tok) {
      tok.x = Math.max(20, Math.min(1180, world.x - state.dragOffsetX));
      tok.y = Math.max(20, Math.min(780, world.y - state.dragOffsetY));
      drawCanvas();
    }
  } else if (state.panning) {
    state.camX = e.clientX - state.dragOffsetX;
    state.camY = e.clientY - state.dragOffsetY;
    drawCanvas();
  }
});

function finishPointer(e) {
  state.pointers.delete(e.pointerId);
  if (state.pointers.size < 2) state.lastPinchDist = null;

  if (state.draggingTokenId && state.campaign) {
    const tok = state.campaign.tokens.find((t) => t.id === state.draggingTokenId);
    state.draggingTokenId = null;
    if (tok) {
      api(`/campaigns/${state.campaignId}/tokens/${tok.id}`, {
        method: "PUT",
        body: JSON.stringify({ x: tok.x, y: tok.y }),
      }).catch((err) => alert(err.message));
    }
  }
  state.panning = false;
}

canvas.addEventListener("pointerup", finishPointer);
canvas.addEventListener("pointercancel", finishPointer);

canvas.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.1 : 0.9;
    state.zoom = Math.min(2.5, Math.max(0.4, state.zoom * factor));
    drawCanvas();
  },
  { passive: false }
);

// ---------- Renderização de Tokens, Fichas e Chat ----------
function renderTokenList() {
  const wrap = el("gm-token-list");
  const tokens = state.campaign?.tokens || [];
  wrap.innerHTML = tokens
    .map(
      (t) => `
      <div class="token-row">
        <span><strong style="color:${escapeHtml(t.color)}">●</strong> ${escapeHtml(t.name)} ${t.is_visible_to_players ? "" : "(oculto)"}</span>
        <div class="row-gap">
          <button class="btn btn-sm btn-ghost" data-toggle-vis="${t.id}" data-vis="${t.is_visible_to_players ? 0 : 1}">${t.is_visible_to_players ? "Ocultar" : "Mostrar"}</button>
          <button class="btn btn-sm btn-danger" data-del-token="${t.id}">X</button>
        </div>
      </div>`
    )
    .join("");
}

function renderSheets() {
  const wrap = el("sheets-grid");
  const sheets = state.campaign?.sheets || [];
  if (!sheets.length) {
    wrap.innerHTML = `<div class="card muted">Nenhuma ficha disponível para o seu perfil nesta campanha.</div>`;
    return;
  }

  wrap.innerHTML = sheets
    .map((s) => {
      const stats = s.stats || {};
      const invText = (s.inventory || []).join(", ");
      return `
        <form class="card stack sheet-card" data-sheet-id="${s.id}">
          <div class="row-gap">
            <input name="character_name" value="${escapeHtml(s.character_name)}" class="grow" />
            <span class="pill pill-ok">${s.is_npc ? "NPC" : "PC"}</span>
          </div>
          <div class="row-gap">
            <input name="class_role" value="${escapeHtml(s.class_role || "")}" placeholder="Classe" class="grow" />
            <label class="field compact"><span>Nv</span><input name="level" type="number" value="${s.level}" /></label>
          </div>
          <div class="row-gap">
            <label class="field compact"><span>PV</span><input name="hp_current" type="number" value="${s.hp_current}" /></label>
            <label class="field compact"><span>PV Max</span><input name="hp_max" type="number" value="${s.hp_max}" /></label>
            <label class="field compact"><span>PM</span><input name="mp_current" type="number" value="${s.mp_current}" /></label>
            <label class="field compact"><span>PM Max</span><input name="mp_max" type="number" value="${s.mp_max}" /></label>
          </div>
          <div class="stats-grid">
            ${["FOR", "DES", "CON", "INT", "SAB", "CAR"]
              .map(
                (k) => `<label class="field"><span>${k}</span><input name="stat_${k}" type="number" value="${stats[k] ?? 10}" /></label>`
              )
              .join("")}
          </div>
          <label class="field">
            <span>Inventário (separado por vírgula)</span>
            <input name="inventory" value="${escapeHtml(invText)}" />
          </label>
          <label class="field">
            <span>Anotações</span>
            <textarea name="notes" rows="2">${escapeHtml(s.notes || "")}</textarea>
          </label>
          <button class="btn btn-primary btn-sm" type="submit">Salvar Ficha</button>
        </form>`;
    })
    .join("");
}

function renderMessages() {
  const msgs = state.campaign?.messages || [];
  const chatHtml = msgs
    .map(
      (m) => `
      <div class="log-item ${m.kind}">
        <strong>${escapeHtml(m.author_name)}</strong>: ${escapeHtml(m.content)}
      </div>`
    )
    .join("");
  el("chat-messages").innerHTML = chatHtml;
  el("dice-log").innerHTML = msgs
    .filter((m) => m.kind === "roll")
    .slice(-12)
    .reverse()
    .map((m) => `<div class="log-item roll"><strong>${escapeHtml(m.author_name)}</strong>: ${escapeHtml(m.content)}</div>`)
    .join("");
}

// ---------- Eventos da UI ----------
el("btn-server-config").addEventListener("click", () => {
  el("api-url-input").value = state.apiUrl;
  el("health-result").textContent = "";
  el("server-dialog").showModal();
});

el("btn-test-health").addEventListener("click", async () => {
  setApiUrl(el("api-url-input").value);
  try {
    const r = await api("/health");
    el("health-result").textContent = `OK (${r.status})`;
    setStatus(true);
  } catch (err) {
    el("health-result").textContent = `Falha: ${err.message}`;
    setStatus(false);
  }
});

el("server-form").addEventListener("submit", (e) => {
  e.preventDefault();
  setApiUrl(el("api-url-input").value);
  el("server-dialog").close();
  if (state.token) refreshAll();
});

el("tab-login").addEventListener("click", () => {
  el("tab-login").classList.add("active");
  el("tab-register").classList.remove("active");
  el("login-form").classList.remove("hidden");
  el("register-form").classList.add("hidden");
});

el("tab-register").addEventListener("click", () => {
  el("tab-register").classList.add("active");
  el("tab-login").classList.remove("active");
  el("register-form").classList.remove("hidden");
  el("login-form").classList.add("hidden");
});

async function handleAuth(endpoint, payload) {
  el("auth-error").classList.add("hidden");
  try {
    const data = await api(endpoint, { method: "POST", body: JSON.stringify(payload) });
    state.token = data.token;
    state.user = data.user;
    localStorage.setItem(STORAGE_KEYS.token, state.token);
    localStorage.setItem(STORAGE_KEYS.user, JSON.stringify(state.user));
    showApp();
  } catch (err) {
    el("auth-error").textContent = err.message;
    el("auth-error").classList.remove("hidden");
  }
}

el("login-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  handleAuth("/auth/login", Object.fromEntries(fd.entries()));
});

el("register-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  handleAuth("/auth/register", Object.fromEntries(fd.entries()));
});

el("btn-logout").addEventListener("click", async () => {
  try { await api("/auth/logout", { method: "POST" }); } catch {}
  localStorage.removeItem(STORAGE_KEYS.token);
  localStorage.removeItem(STORAGE_KEYS.user);
  state.token = "";
  state.user = null;
  showAuth();
});

document.querySelectorAll(".nav-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const tab = btn.dataset.tab;
    document.querySelectorAll(".nav-btn").forEach((b) => b.classList.toggle("active", b === btn));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
    el(`tab-${tab}`).classList.add("active");
    if (tab === "map") resizeCanvas();
  });
});

el("campaign-select").addEventListener("change", (e) => {
  state.campaignId = Number(e.target.value);
  localStorage.setItem(STORAGE_KEYS.campaignId, String(state.campaignId));
  refreshCampaignState();
});

document.querySelectorAll("[data-dice]").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const sides = Number(btn.dataset.dice);
    const count = Number(el("dice-count").value || 1);
    const modifier = Number(el("dice-mod").value || 0);
    const label = el("dice-label").value || "";
    try {
      await api(`/campaigns/${state.campaignId}/rolls`, {
        method: "POST",
        body: JSON.stringify({ sides, count, modifier, label }),
      });
      refreshCampaignState();
    } catch (err) {
      alert(err.message);
    }
  });
});

el("btn-zoom-in").addEventListener("click", () => { state.zoom = Math.min(2.5, state.zoom * 1.15); drawCanvas(); });
el("btn-zoom-out").addEventListener("click", () => { state.zoom = Math.max(0.4, state.zoom * 0.85); drawCanvas(); });
el("btn-zoom-reset").addEventListener("click", () => { state.zoom = 1; state.camX = 0; state.camY = 0; drawCanvas(); });

el("btn-tool-fog").addEventListener("click", () => {
  state.fogPaintMode = !state.fogPaintMode;
  el("btn-tool-fog").textContent = `Pintar Névoa: ${state.fogPaintMode ? "ON" : "OFF"}`;
});

el("map-config-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  await api(`/campaigns/${state.campaignId}`, {
    method: "PUT",
    body: JSON.stringify({
      map_url: el("map-url-input").value,
      grid_size: Number(el("grid-size-input").value || 56),
      fog_enabled: el("fog-enabled-input").checked,
    }),
  });
  refreshCampaignState();
});

el("token-create-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const ownerVal = el("token-owner-select").value;
  await api(`/campaigns/${state.campaignId}/tokens`, {
    method: "POST",
    body: JSON.stringify({
      name: el("token-name-input").value,
      color: el("token-color-input").value,
      owner_user_id: ownerVal ? Number(ownerVal) : null,
      is_visible_to_players: el("token-visible-input").checked,
    }),
  });
  el("token-name-input").value = "";
  refreshCampaignState();
});

el("gm-token-list").addEventListener("click", async (e) => {
  const delId = e.target.dataset.delToken;
  const visId = e.target.dataset.toggleVis;
  if (delId) {
    await api(`/campaigns/${state.campaignId}/tokens/${delId}`, { method: "DELETE" });
    refreshCampaignState();
  } else if (visId) {
    await api(`/campaigns/${state.campaignId}/tokens/${visId}`, {
      method: "PUT",
      body: JSON.stringify({ is_visible_to_players: e.target.dataset.vis === "1" }),
    });
    refreshCampaignState();
  }
});

el("notice-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const txt = el("notice-input").value.trim();
  if (!txt) return;
  await api(`/campaigns/${state.campaignId}/chat`, {
    method: "POST",
    body: JSON.stringify({ content: txt, kind: "notice" }),
  });
  el("notice-input").value = "";
  refreshCampaignState();
});

el("btn-new-sheet").addEventListener("click", () => el("new-sheet-form").classList.toggle("hidden"));

el("new-sheet-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const ownerVal = el("sheet-new-owner").value;
  await api(`/campaigns/${state.campaignId}/sheets`, {
    method: "POST",
    body: JSON.stringify({
      character_name: el("sheet-new-name").value,
      user_id: ownerVal ? Number(ownerVal) : null,
      is_npc: el("sheet-new-npc").checked,
      class_role: el("sheet-new-class").value,
      level: Number(el("sheet-new-level").value || 1),
    }),
  });
  e.target.reset();
  e.target.classList.add("hidden");
  refreshCampaignState();
});

el("sheets-grid").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target.closest(".sheet-card");
  if (!form) return;
  const sheetId = form.dataset.sheetId;
  const fd = new FormData(form);
  const stats = {};
  for (const k of ["FOR", "DES", "CON", "INT", "SAB", "CAR"]) {
    stats[k] = Number(fd.get(`stat_${k}`) || 10);
  }
  const inventory = String(fd.get("inventory") || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  await api(`/campaigns/${state.campaignId}/sheets/${sheetId}`, {
    method: "PUT",
    body: JSON.stringify({
      character_name: fd.get("character_name"),
      class_role: fd.get("class_role"),
      level: Number(fd.get("level") || 1),
      hp_current: Number(fd.get("hp_current") || 0),
      hp_max: Number(fd.get("hp_max") || 1),
      mp_current: Number(fd.get("mp_current") || 0),
      mp_max: Number(fd.get("mp_max") || 0),
      stats,
      inventory,
      notes: fd.get("notes"),
    }),
  });
  alert("Ficha salva!");
  refreshCampaignState();
});

el("create-campaign-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const created = await api("/campaigns", {
    method: "POST",
    body: JSON.stringify({ name: el("new-campaign-name").value }),
  });
  el("new-campaign-name").value = "";
  state.campaignId = created.id;
  localStorage.setItem(STORAGE_KEYS.campaignId, String(created.id));
  refreshAll();
});

async function saveCampaignNotes(patch) {
  await api(`/campaigns/${state.campaignId}`, { method: "PUT", body: JSON.stringify(patch) });
  alert("Salvo!");
  refreshCampaignState();
}

el("btn-save-diary").addEventListener("click", () => saveCampaignNotes({ session_diary: el("diary-text").value }));
el("btn-save-lore").addEventListener("click", () => saveCampaignNotes({ lore: el("lore-text").value }));
el("btn-save-secrets").addEventListener("click", () => saveCampaignNotes({ gm_secret_notes: el("gm-secrets-text").value }));

el("chat-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const content = el("chat-input").value.trim();
  if (!content) return;
  await api(`/campaigns/${state.campaignId}/chat`, {
    method: "POST",
    body: JSON.stringify({ content, kind: "chat" }),
  });
  el("chat-input").value = "";
  refreshCampaignState();
});

window.addEventListener("resize", resizeCanvas);
el("api-url-input").value = state.apiUrl;
resizeCanvas();

if (state.token && state.user) {
  showApp();
} else {
  showAuth();
}
