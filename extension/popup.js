const select = (id) => document.getElementById(id);
let connection = null;
let workspace = null;

function status(message, error = false) {
  const target = select("status");
  target.textContent = message;
  target.dataset.error = String(error);
}

function baseUrl(value) {
  const url = new URL(value.trim());
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname)
      || url.username || url.password || url.search || url.hash
      || !["/", "/api/v1", "/api/v1/"].includes(url.pathname)) {
    throw new Error("请输入本机地址，例如 http://127.0.0.1:8080。");
  }
  return url.origin;
}

async function request(config, path, init = {}) {
  const response = await fetch(config.server + "/api/v1" + path, {
    ...init,
    headers: { Authorization: "Bearer " + config.token, ...init.headers },
    redirect: "error",
    credentials: "omit",
  });
  if (response.status === 401) {
    throw new Error("令牌已失效，请在工作台设置生成新令牌。");
  }
  const body = await response.json();
  if (!response.ok) {
    throw new Error(typeof body.detail === "string" ? body.detail : "采集请求失败，请检查设置。");
  }
  return body;
}

function folderPaths(folders) {
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  return folders.map((folder) => {
    const names = [folder.name];
    const visited = new Set([folder.id]);
    let parent = folder.parent_id;
    while (parent && !visited.has(parent) && byId.has(parent)) {
      visited.add(parent);
      const current = byId.get(parent);
      names.unshift(current.name);
      parent = current.parent_id;
    }
    return { id: folder.id, name: names.join(" / ") };
  }).sort((left, right) => left.name.localeCompare(right.name, "zh-CN"));
}

async function connect(config, remember = false) {
  const result = await request(config, "/capture/connection");
  connection = config;
  workspace = result.workspace;
  select("workspace").textContent = workspace.name;
  const folders = select("folder");
  folders.replaceChildren(new Option("根目录", ""));
  for (const folder of folderPaths(result.folders)) {
    folders.add(new Option(folder.name, folder.id));
  }
  const { lastFolder } = await chrome.storage.local.get("lastFolder");
  if ([...folders.options].some((option) => option.value === lastFolder)) {
    folders.value = lastFolder;
  }
  select("submit").disabled = false;
  select("settings").open = false;
  if (remember) {
    await chrome.storage.local.set({ connection });
    status("已连接。");
  }
}

async function currentPage() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !/^https?:\/\//i.test(tab.url || "")) {
    throw new Error("当前标签页不支持剪藏，请打开 HTTP(S) 网页。");
  }
  const [result] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: () => {
      const selection = window.getSelection()?.toString().trim();
      const main = document.querySelector("article") || document.querySelector("main")
        || document.querySelector('[role="main"]') || document.body;
      return {
        title: document.title || location.hostname,
        url: location.href,
        text: (selection || main?.innerText || "").trim().slice(0, 100000),
      };
    },
  });
  select("title").value = result.result.title.slice(0, 240);
  select("source").value = result.result.url;
  select("content").value = result.result.text;
}

select("connect").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const config = { server: baseUrl(select("server").value), token: select("token").value.trim() };
    await connect(config, true);
  } catch (error) {
    status(error.message, true);
  }
});

select("disconnect").addEventListener("click", async () => {
  await chrome.storage.local.remove(["connection", "lastFolder"]);
  connection = null;
  workspace = null;
  select("workspace").textContent = "未连接";
  select("token").value = "";
  select("submit").disabled = true;
  select("folder").replaceChildren(new Option("根目录", ""));
  select("open-import").hidden = true;
  status("已断开连接。");
});

select("clip").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!connection || !workspace) {
    status("请先连接本机工作台。", true);
    return;
  }
  const config = connection;
  const payload = {
    workspace_id: workspace.id,
    folder_id: select("folder").value || null,
    title: select("title").value.trim(),
    source_url: select("source").value.trim(),
    kind: "web",
    text: select("content").value.trim(),
  };
  if (!payload.title || !payload.text) {
    status("请输入标题和正文。", true);
    return;
  }
  const button = select("submit");
  button.disabled = true;
  status("正在保存…");
  try {
    const body = JSON.stringify(payload);
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
    const key = "clip-" + Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const record = await request(config, "/imports", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": key },
      body,
    });
    await chrome.storage.local.set({ lastFolder: payload.folder_id || "" });
    const link = select("open-import");
    link.href = config.server + "/imports?record=" + encodeURIComponent(record.import_id);
    link.hidden = false;
    status("已加入待沉淀队列。");
  } catch (error) {
    status(error.message, true);
    if (error.message.includes("令牌已失效")) {
      select("settings").open = true;
      select("token").focus();
    }
  } finally {
    button.disabled = !connection;
  }
});

async function initialize() {
  const [page, saved] = await Promise.allSettled([currentPage(), chrome.storage.local.get("connection")]);
  const savedConnection = saved.status === "fulfilled" ? saved.value.connection : null;
  if (!savedConnection) {
    select("settings").open = true;
  } else {
    select("server").value = savedConnection.server;
    select("token").value = savedConnection.token;
    try {
      await connect(savedConnection);
    } catch (error) {
      select("settings").open = true;
      status(error.message, true);
    }
  }
  if (page.status === "rejected") {
    status(page.reason.message || "无法读取网页内容。", true);
  }
}

initialize();
