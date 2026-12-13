const $ = (id) => document.getElementById(id);

const state = {
  servers: [],
  selectedName: null,
  history: [],
};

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

  $("server-count").textContent = `${state.servers.length} 台`;
  $("connected-count").textContent = `${state.servers.filter((s) => s.connected).length} 已连接`;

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
    return [server.name, server.host, server.username]
      .join(" ")
      .toLowerCase()
      .includes(query);
  });

  const nothing = visible.length === 0;
  $("list-empty").hidden = !nothing;
  if (nothing) {
    $("list-empty").innerHTML =
      state.servers.length === 0
        ? '没有可用的服务器。<br />用 <code>--config-file</code>、<code>--ssh</code> 或 <code>--host</code> 配置后重启服务。'
        : "没有匹配的服务器。";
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
      [server.transportMode, ""],
      [server.restricted ? "白名单" : "不限命令", server.restricted ? "" : "warn"],
      [server.proxy ? "代理" : null, ""],
    ]) {
      if (!text) continue;
      const tag = document.createElement("span");
      tag.className = `tag ${cls}`.trim();
      tag.textContent = text;
      foot.append(tag);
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
    // Status probes are collected right after the session comes up.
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

// --------------------------------------------------------------------- init

$("search").addEventListener("input", renderList);
$("btn-refresh").addEventListener("click", async () => {
  try {
    await loadServers();
    toast("已刷新", "ok");
  } catch (error) {
    toast(error.message, "err");
  }
});
$("btn-test").addEventListener("click", runTest);
$("btn-exec").addEventListener("click", runExec);
$("exec-cmd").addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
    event.preventDefault();
    runExec();
  }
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
