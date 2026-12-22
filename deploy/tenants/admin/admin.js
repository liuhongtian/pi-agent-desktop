const $ = id => document.getElementById(id);
const dialog = document.querySelector("dialog");
const token = location.hash.slice(1) || sessionStorage.getItem("pi-admin");
if (location.hash) {
  history.replaceState(null, "", "/");
  sessionStorage.setItem("pi-admin", token);
}
let state, action, selected;
let filter = "all";
let busy = false;
const statuses = { healthy: "正常", running: "运行中", starting: "启动中", unhealthy: "异常", exited: "已退出",
  created: "已创建", restarting: "重启中", paused: "已暂停", dead: "异常" };
const actions = { add: "新增用户", disable: "停用", enable: "恢复", rotate: "重置密码", apply: "应用配置" };
function showError(message = "") {
  const el = $(dialog.open ? "dialogError" : "error");
  el.hidden = !message;
  el.textContent = message;
}
function status(value) {
  return state.available ? statuses[value] || "未运行" : "未知";
}
function part(parent, tag, text, cls = "") {
  const item = document.createElement(tag);
  item.textContent = text;
  item.className = cls;
  parent.append(item);
  return item;
}
function renderRows() {
  const search = $("search").value.trim().toLowerCase();
  const matches = state.users.filter(user => user.origin.includes(search));
  const enabled = matches.filter(user => user.enabled).length;
  for (const button of $("filters").children) {
    const key = button.dataset.filter;
    button.setAttribute("aria-pressed", String(filter === key));
    button.textContent = { all: "全部 " + matches.length, enabled: "已启用 " + enabled, disabled: "已停用 " + (matches.length - enabled) }[key];
  }
  const rows = $("rows");
  rows.replaceChildren();
  for (const u of matches) {
    if (filter !== "all" && u.enabled !== (filter === "enabled")) continue;
    const row = part(rows, "div", "", "ta-row");
    const user = part(row, "div", "", "ta-user");
    part(user, "b", u.name[0].toUpperCase());
    const identity = part(user, "div", "");
    part(identity, "strong", u.name);
    part(identity, "small", u.origin);
    part(row, "span", u.enabled ? "已启用" : "已停用", u.enabled ? "ta-on" : "");
    part(row, "span", status(u.runtime), ["unhealthy", "dead"].includes(u.runtime) ? "danger" : "");
    const buttons = part(row, "div", "", "ta-actions");
    const copy = part(buttons, "button", "复制地址");
    copy.onclick = () => copyText(copy, u.origin);
    for (const key of u.enabled ? ["rotate", "disable"] : ["enable"]) {
      part(buttons, "button", actions[key], key === "disable" ? "danger" : "").onclick = () => open(key, u.name);
    }
  }
  if (!rows.childElementCount) part(rows, "p", state.users.length ? "没有匹配的用户" : "还没有用户。点击「新增用户」创建第一个工作区。", "ta-empty");
}
function render() {
  $("init").hidden = state.initialized;
  $("add").hidden = $("panel").hidden = !state.initialized;
  if (!state.initialized) {
    $("message").textContent = "尚未找到账号配置。";
    return;
  }
  $("site").textContent = state.domain;
  $("https").textContent = state.https === "external" ? "外部代理" :
    (state.https === "local" ? "本机" : "公网") + " · Caddy " + status(state.caddy);
  $("gateway").textContent = status(state.gateway);
  $("apply").classList.toggle("primary", state.pending);
  $("message").textContent = (state.pending ? "有配置尚未确认应用，请核对后点击「应用配置」。" : "当前配置已应用。") +
    (state.available ? "" : " 无法读取容器状态，请检查 Docker。");
  renderRows();
}
async function copyText(button, text) {
  const previous = button.textContent;
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = "已复制";
    setTimeout(() => { button.textContent = previous; }, 1800);
  } catch { showError("无法访问剪贴板，请手动复制。"); }
}
function open(key, name = "") {
  if (busy) return;
  selected = name;
  action = key;
  $("title").textContent = actions[key] + (name ? " · " + name : "");
  $("hint").textContent = {
    add: "用户名也是个人子域名。以小写字母开头，可含数字和短横线，最长 32 位。",
    disable: "应用后将停止此用户的容器和任务。个人文件及会话会保留。",
    enable: "恢复原有数据并生成新密码。仅应将登录信息交给原用户。",
    rotate: "将生成新密码。应用后旧密码和登录状态失效，该用户的运行任务可能中断。",
    apply: "将同步全部账号并更新 Docker 服务。变更可能中断任务或导致其他用户短暂重连。" +
      (state.https === "public" ? " 公网模式将在所有接口开放 80 和 443 端口。" : ""),
  }[key];
  $("fields").hidden = key !== "add";
  $("username").required = key === "add";
  $("username").value = $("preview").textContent = "";
  $("secret").hidden = $("dialogError").hidden = true;
  $("confirm").hidden = false;
  $("confirm").textContent = actions[key];
  $("cancel").textContent = "取消";
  dialog.showModal();
  (key === "add" ? $("username") : $("cancel")).focus();
}
async function submit(key, name) {
  if (busy) return;
  busy = true;
  showError();
  document.querySelector("main").inert = true;
  $("confirm").disabled = $("cancel").disabled = true;
  const progress = dialog.open ? $("hint") : $("message");
  const saved = progress.textContent;
  progress.textContent = key === "apply" ? "正在检查配置并更新容器，请稍候…" : "正在读取部署状态…";
  try {
    const result = await fetch("/manage", {
      method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ action: key, name, revision: state?.revision ?? null, domain: $("domain").value.trim() }),
    });
    const { credential, error, ...next } = await result.json();
    if (!result.ok) throw new Error(error || "管理链接无效，请从终端重新打开。");
    state = next;
    if (key === "add") { filter = "all"; $("search").value = ""; }
    render();
    if (credential) {
      selected = credential.name;
      action = null;
      $("title").textContent = selected + " · " + state.domain;
      $("hint").textContent = "请现在保存登录信息，关闭后无法再次查看。应用配置后新密码才会生效。";
      $("fields").hidden = $("confirm").hidden = true;
      $("username").required = false;
      $("secret").hidden = false;
      $("password").value = credential.password;
      $("password").type = "password";
      $("reveal").textContent = "显示";
      $("cancel").textContent = "完成";
    } else if (dialog.open) dialog.close();
  } catch (error) {
    progress.textContent = saved;
    showError(error instanceof TypeError ? "连接失败，请检查管理服务并刷新状态。" : error.message);
  } finally {
    busy = false;
    document.querySelector("main").inert = false;
    $("confirm").disabled = $("cancel").disabled = false;
  }
}
$("editor").onsubmit = e => { e.preventDefault(); if (action) void submit(action, action === "add" ? $("username").value.trim() : selected); };
$("init").onsubmit = e => { e.preventDefault(); void submit("init"); };
$("username").oninput = () => { $("preview").textContent = "https://" + ($("username").value || "alice") + "." + state.domain; };
$("cancel").onclick = () => dialog.close();
dialog.oncancel = e => { if (busy) e.preventDefault(); };
dialog.onclose = () => { $("password").value = ""; };
$("reveal").onclick = () => {
  const hidden = $("password").type === "password";
  $("password").type = hidden ? "text" : "password";
  $("reveal").textContent = hidden ? "隐藏" : "显示";
};
$("copy").onclick = () => copyText($("copy"), "https://" + selected + "." + state.domain + "\n" + $("password").value);
$("refresh").onclick = () => submit("list");
$("search").oninput = renderRows;
for (const b of $("filters").children) b.onclick = () => { filter = b.dataset.filter; renderRows(); };
$("add").onclick = () => open("add");
$("apply").onclick = () => open("apply");
void submit("list");
