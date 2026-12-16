const $ = (id) => document.getElementById(id);

const state = {
  servers: [],
  editable: false,
  selectedName: null,
  history: [],
  editingName: null,
};

const AUTH_LABEL = { password: "密码", key: "私钥", agent: "SSH Agent" };

// ------------------------------------------------------------------ helpers

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: options.body ? { "content-type": "application/json" } : {},
  });

  const text = await response.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { error: text };
    }
  }

  if (!response.ok) {
    const message = payload?.error?.message || payload?.error || `HTTP ${response.status}`;
    throw new Error(message);
  }

  return payload;
}

function toast(message, kind = "") {
  const node = document.createElement("div");
  node.className = `toast ${kind}`;
  node.textContent = message;
  $("toasts").append(node);
  setTimeout(() => node.remove(), 4200);
}

function fmtTime(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? String(iso) : date.toLocaleString("zh-CN", { hour12: false });
}

function fmtDuration(ms) {
  if (ms === null || ms === undefined) return "—";
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} s`;
}

function selected() {
  return state.servers.find((server) => server.name === state.selectedName) || null;
}

function statusDot(server) {
  if (!server.connected) return "unknown";
  return server.status?.reachable === false ? "err" : "ok";
}

// ------------------------------------------------------------------ loading

async function loadHealth() {
  try {
    const health = await api("api/health");
    state.editable = health.editable === true;
    $("version").textContent = `v${health.version}`;
    $("mcp-path").textContent = health.mcpPath;
    $("health-text").textContent = `服务在线 · ${health.servers.connected}/${health.servers.total} 已连接`;
    $("health-pill").firstElementChild.className = "dot ok";
  } catch (error) {
    $("health-text").textContent = "服务不可用";
    $("health-pill").firstElementChild.className = "dot err";
    console.error(error);
  }
}

async function loadServers({ keepSelection = true } = {}) {
  const payload = await api("api/servers");
  state.servers = payload.servers;
  state.editable = payload.editable === true;

  $("server-count").textContent = `${state.servers.length} 台`;
  $("connected-count").textContent = `${state.servers.filter((s) => s.connected).length} 已连接`;
  $("btn-add").hidden = !state.editable;
  $("readonly-hint").hidden = state.editable;

  if (!keepSelection || !state.servers.some((server) => server.name === state.selectedName)) {
    state.selectedName = state.servers[0]?.name ?? null;
  }

  renderList();
  renderDetail();
  if (state.selectedName) {
    await loadHistory(state.selectedName);
  }
}

async function loadHistory(serverName) {
  if (!serverName) {
    state.history = [];
    renderHistory();
    return;
  }

  try {
    const payload = await api(`api/history?server=${encodeURIComponent(serverName)}&limit=20`);
    state.history = payload.entries;
  } catch (error) {
    console.error(error);
    state.history = [];
  }

  renderHistory();
}

// ------------------------------------------------------------------ render

function renderList() {
  const query = $("search").value.trim().toLowerCase();
  const list = $("server-list");
  list.replaceChildren();

  const visible = state.servers.filter((server) => {
    if (!query) return true;
    return [server.name, server.host, server.username].join(" ").toLowerCase().includes(query);
  });

  const nothing = visible.length === 0;
  $("list-empty").hidden = !nothing;
  if (nothing) {
    $("list-empty").innerHTML = state.servers.length === 0
      ? (state.editable
          ? '还没有设备。点上面的「+ 添加设备」登记第一台 SSH 主机。'
          : '没有可用的服务器。<br />用 <code>--config-file</code>、<code>--ssh</code> 或 <code>--host</code> 配置后重启服务。')
      : "没有匹配的设备。";
  }

  for (const server of visible) {
    const item = document.createElement("li");
    item.className = `server${server.name === state.selectedName ? " active" : ""}`;

    const top = document.createElement("div");
    top.className = "server-top";
    const dot = document.createElement("span");
    dot.className = `dot ${statusDot(server)}`;
    const name = document.createElement("span");
    name.className = "server-name";
    name.textContent = server.name;
    top.append(dot, name);

    const addr = document.createElement("div");
    addr.className = "server-addr";
    addr.textContent = `${server.username}@${server.host}:${server.port}`;

    const foot = document.createElement("div");
    foot.className = "server-foot";
    for (const [text, cls] of [
      [AUTH_LABEL[server.authType] ?? server.authType, ""],
      [server.restricted ? "白名单" : "不限命令", server.restricted ? "" : "warn"],
      [server.proxy ? "代理" : null, ""],
    ]) {
      if (!text) continue;
      const tag = document.createElement("span");
      tag.className = `tag ${cls}`.trim();
      tag.textContent = text;
      foot.append(tag);
    }

    if (state.editable) {
      const actions = document.createElement("div");
      actions.className = "server-actions";

      const edit = document.createElement("span");
      edit.className = "tag action";
      edit.textContent = "编辑";
      edit.addEventListener("click", (event) => {
        event.stopPropagation();
        openDeviceModal(server);
      });

      const remove = document.createElement("span");
      remove.className = "tag action danger";
      remove.textContent = "删除";
      remove.addEventListener("click", (event) => {
        event.stopPropagation();
        deleteDevice(server);
      });

      actions.append(edit, remove);
      foot.append(actions);
    }

    item.append(top, addr, foot);
    item.addEventListener("click", async () => {
      state.selectedName = server.name;
      $("console").hidden = true;
      renderList();
      renderDetail();
      await loadHistory(server.name);
    });
    list.append(item);
  }
}

function renderDetail() {
  const server = selected();
  $("detail-empty").hidden = Boolean(server);
  $("detail").hidden = !server;
  if (!server) return;

  $("d-dot").className = `dot ${statusDot(server)}`;
  $("d-name").textContent = server.name;
  $("d-addr").textContent = `${server.username}@${server.host}:${server.port}`;
  $("d-transport").textContent = `transport: ${server.transportMode}`;

  const policy = $("d-policy");
  policy.textContent = server.restricted ? "命令白名单已启用" : "无白名单（全部放行）";
  policy.className = `badge ${server.restricted ? "ok" : "warn"}`;

  renderStatus(server);
}

function renderStatus(server) {
  const grid = $("status-grid");
  const hint = $("status-hint");
  grid.replaceChildren();

  const status = server.status;
  if (!status) {
    hint.textContent = "连接后自动采集系统信息；点击「测试连接」立即采集。";
    return;
  }

  const memory = status.memory ? `${status.memory.free} 可用 / ${status.memory.total}` : null;
  const disk = status.diskSpace ? `${status.diskSpace.free} 可用 / ${status.diskSpace.total}` : null;
  const ips = Array.isArray(status.ipAddresses) ? status.ipAddresses.join(", ") : null;

  const cards = [
    ["主机名", status.hostname, true],
    ["系统", [status.osName, status.osVersion].filter(Boolean).join(" ") || null, false],
    ["内核", status.kernelVersion, true],
    ["运行时长", status.uptime, false],
    ["IP", ips, true],
    ["CPU", status.cpu?.name ? `${status.cpu.name}${status.cpu.usage ? ` · ${status.cpu.usage}%` : ""}` : null, false],
    ["内存", memory, false],
    ["磁盘", disk, false],
  ];

  for (const [label, value, mono] of cards) {
    if (!value) continue;
    const cell = document.createElement("div");
    const labelNode = document.createElement("div");
    labelNode.className = "stat-label";
    labelNode.textContent = label;
    const valueNode = document.createElement("div");
    valueNode.className = `stat-value${mono ? " mono" : ""}`;
    valueNode.textContent = String(value);
    cell.append(labelNode, valueNode);
    grid.append(cell);
  }

  hint.textContent = status.lastUpdated ? `系统信息采集于 ${fmtTime(status.lastUpdated)}` : "";
}

function renderHistory() {
  const list = $("history-list");
  list.replaceChildren();

  if (state.history.length === 0) {
    const empty = document.createElement("li");
    empty.style.cursor = "default";
    empty.style.color = "var(--muted)";
    empty.textContent = "暂无执行记录";
    list.append(empty);
    return;
  }

  for (const entry of state.history) {
    const li = document.createElement("li");
    const dot = document.createElement("span");
    dot.className = `dot ${entry.ok ? "ok" : "err"}`;
    const command = document.createElement("code");
    command.textContent = entry.command;
    const meta = document.createElement("span");
    meta.className = "when";
    meta.textContent = `${entry.exitCode === null ? "—" : `exit ${entry.exitCode}`} · ${fmtDuration(entry.durationMs)} · ${fmtTime(entry.startedAt)}`;
    li.append(dot, command, meta);
    li.addEventListener("click", () => showHistory(entry.id));
    list.append(li);
  }
}

function showHistory(id) {
  api(`api/history/${encodeURIComponent(id)}`)
    .then((entry) => {
      renderConsole({
        ok: entry.ok,
        exitCode: entry.exitCode,
        durationMs: entry.durationMs,
        output: entry.output,
        error: null,
      });
    })
    .catch((error) => toast(error.message, "err"));
}

function renderConsole(result) {
  $("console").hidden = false;
  const badge = $("c-badge");
  badge.className = `badge ${result.ok ? "ok" : "err"}`;
  badge.textContent = result.ok ? "成功" : result.exitCode !== null ? `退出码 ${result.exitCode}` : "失败";

  const parts = [
    result.exitCode !== null && result.exitCode !== undefined ? `exit ${result.exitCode}` : null,
    fmtDuration(result.durationMs),
    result.error?.message || null,
  ].filter(Boolean);
  $("c-meta").textContent = parts.join(" · ");

  const out = $("c-out");
  out.textContent = result.output || "(无输出)";
  out.className = result.output ? "out" : "out muted";

  $("c-copy").onclick = async () => {
    try {
      await navigator.clipboard.writeText(result.output || "");
      toast("已复制", "ok");
    } catch {
      toast("复制失败，请手动选择文本", "err");
    }
  };
}

// ---------------------------------------------------------------- device form

function authFieldsVisibility() {
  const auth = $("f-auth").value;
  $("group-password").style.display = auth === "password" ? "" : "none";
  $("group-key").style.display = auth === "key" ? "" : "none";
}

function openDeviceModal(server = null) {
  state.editingName = server?.name ?? null;
  $("modal-title").textContent = server ? `编辑设备 · ${server.name}` : "添加设备";
  $("f-name").value = server?.name ?? "";
  $("f-name").disabled = Boolean(server);
  $("f-host").value = server?.host ?? "";
  $("f-port").value = server?.port ?? 22;
  $("f-user").value = server?.username ?? "";
  $("f-auth").value = server?.authType ?? "password";
  $("f-password").value = "";
  $("f-password").placeholder = server?.authType === "password" ? "留空表示不修改" : "登录密码";
  $("f-keypath").value = "";
  $("f-keypath").placeholder = server?.authType === "key" ? "留空表示沿用当前私钥" : "~/.ssh/id_ed25519";
  $("f-key").value = "";
  $("f-passphrase").value = "";
  $("f-whitelist").value = (server?.commandWhitelist ?? []).join(",");
  $("f-remote-paths").value = (server?.allowedRemotePaths ?? []).join(",");
  $("form-error").classList.remove("show");
  $("form-error").textContent = "";
  authFieldsVisibility();
  $("modal").hidden = false;
  setTimeout(() => (server ? $("f-host") : $("f-name")).focus(), 30);
}

function closeDeviceModal() {
  $("modal").hidden = true;
  state.editingName = null;
}

function showFormError(message) {
  const node = $("form-error");
  node.textContent = message;
  node.classList.add("show");
}

function splitList(value) {
  return value
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

async function submitDeviceForm(event) {
  event.preventDefault();

  const authType = $("f-auth").value;
  const payload = {
    host: $("f-host").value.trim(),
    port: Number($("f-port").value) || 22,
    username: $("f-user").value.trim(),
    authType,
    commandWhitelist: splitList($("f-whitelist").value),
    allowedRemotePaths: splitList($("f-remote-paths").value),
  };
  if (!state.editingName) {
    payload.name = $("f-name").value.trim();
  }
  if (!payload.host || !payload.username || (!state.editingName && !payload.name)) {
    showFormError("名称、主机、用户名都是必填项");
    return;
  }

  if (authType === "password") {
    const password = $("f-password").value;
    if (password) payload.password = password;
    if (!state.editingName && !password) {
      showFormError("密码认证需要填写密码");
      return;
    }
  } else if (authType === "key") {
    const keyPath = $("f-keypath").value.trim();
    const key = $("f-key").value.trim();
    const passphrase = $("f-passphrase").value;
    if (keyPath) payload.privateKeyPath = keyPath;
    if (key) payload.privateKey = key;
    if (passphrase) payload.passphrase = passphrase;
    if (!state.editingName && !keyPath && !key) {
      showFormError("私钥认证需要填写私钥路径或粘贴私钥内容");
      return;
    }
  }

  const saveButton = $("btn-save");
  saveButton.disabled = true;
  try {
    if (state.editingName) {
      await api(`api/servers/${encodeURIComponent(state.editingName)}`, {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      toast("设备已更新", "ok");
      closeDeviceModal();
    } else {
      const created = await api("api/servers", { method: "POST", body: JSON.stringify(payload) });
      state.selectedName = created.name;
      toast("设备已添加", "ok");
      closeDeviceModal();
    }
    await loadServers();
  } catch (error) {
    showFormError(error.message);
  } finally {
    saveButton.disabled = false;
  }
}

async function deleteDevice(server) {
  if (!confirm(`确定删除设备「${server.name}」？该操作会写回配置文件，不可恢复。`)) {
    return;
  }
  try {
    await api(`api/servers/${encodeURIComponent(server.name)}`, { method: "DELETE" });
    toast("设备已删除", "ok");
    $("console").hidden = true;
    await loadServers({ keepSelection: false });
  } catch (error) {
    toast(error.message, "err");
  }
}

// ------------------------------------------------------------------ actions

async function runTest() {
  const server = selected();
  if (!server) return;

  const button = $("btn-test");
  button.disabled = true;
  button.textContent = "连接中…";

  try {
    const result = await api(`api/servers/${encodeURIComponent(server.name)}/test`, { method: "POST" });
    if (result.ok) {
      toast(`连接成功 · ${result.latencyMs} ms`, "ok");
    } else {
      toast(`连接失败：${result.error?.message ?? "未知错误"}`, "err");
    }

    await loadServers();
    setTimeout(() => loadServers().catch(() => {}), 1500);
  } catch (error) {
    toast(error.message, "err");
  } finally {
    button.disabled = false;
    button.textContent = "测试连接";
  }
}

async function runExec() {
  const server = selected();
  if (!server) return;

  const command = $("exec-cmd").value.trim();
  if (!command) {
    toast("请先输入命令", "err");
    return;
  }

  const button = $("btn-exec");
  button.disabled = true;
  button.textContent = "执行中…";

  try {
    const body = { command };
    const timeout = Number($("exec-timeout").value);
    if (Number.isFinite(timeout) && timeout > 0) {
      body.timeout = timeout;
    }

    const result = await api(`api/servers/${encodeURIComponent(server.name)}/exec`, {
      method: "POST",
      body: JSON.stringify(body),
    });

    renderConsole(result);
    await loadHistory(server.name);
  } catch (error) {
    toast(error.message, "err");
  } finally {
    button.disabled = false;
    button.textContent = "执行";
  }
}

// ------------------------------------------------------------ listen settings

async function openHttpSettings() {
  try {
    const settings = await api("api/settings/http");
    $("h-host").value = settings.host;
    $("h-port").value = settings.port;
    $("h-error").classList.remove("show");
    $("http-modal").hidden = false;
  } catch (error) {
    toast(error.message, "err");
  }
}

function closeHttpSettings() {
  $("http-modal").hidden = true;
}

async function saveHttpSettings(event) {
  event.preventDefault();
  const host = $("h-host").value.trim();
  const port = Number($("h-port").value);
  if (!host) {
    $("h-error").textContent = "监听地址不能为空";
    $("h-error").classList.add("show");
    return;
  }

  const button = $("btn-http-save");
  button.disabled = true;
  try {
    const result = await api("api/settings/http", {
      method: "PUT",
      body: JSON.stringify({ host, port }),
    });
    closeHttpSettings();
    if (result.port !== Number(location.port)) {
      toast(`已切换到 ${result.url}，请用新地址访问`, "ok");
    } else {
      toast("监听设置已保存，正在重载…", "ok");
      setTimeout(() => location.reload(), 1200);
    }
  } catch (error) {
    $("h-error").textContent = error.message;
    $("h-error").classList.add("show");
  } finally {
    button.disabled = false;
  }
}

// --------------------------------------------------------------------- init

$("search").addEventListener("input", renderList);
$("btn-http").addEventListener("click", () => void openHttpSettings());
$("btn-http-cancel").addEventListener("click", closeHttpSettings);
$("http-modal").addEventListener("click", (event) => {
  if (event.target === $("http-modal")) closeHttpSettings();
});
$("http-form").addEventListener("submit", saveHttpSettings);
$("btn-refresh").addEventListener("click", async () => {
  try {
    await loadServers();
    toast("已刷新", "ok");
  } catch (error) {
    toast(error.message, "err");
  }
});
$("btn-add").addEventListener("click", () => openDeviceModal());
$("btn-cancel").addEventListener("click", closeDeviceModal);
$("modal").addEventListener("click", (event) => {
  if (event.target === $("modal")) closeDeviceModal();
});
$("f-auth").addEventListener("change", authFieldsVisibility);
$("device-form").addEventListener("submit", submitDeviceForm);
$("btn-test").addEventListener("click", runTest);
$("btn-exec").addEventListener("click", runExec);
$("exec-cmd").addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
    event.preventDefault();
    runExec();
  }
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !$("modal").hidden) closeDeviceModal();
});

(async function boot() {
  await loadHealth();
  try {
    await loadServers();
  } catch (error) {
    toast(error.message, "err");
  }
  setInterval(loadHealth, 20_000);
})();
