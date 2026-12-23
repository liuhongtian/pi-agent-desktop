const field = id => document.getElementById(id);
function clearSecret() {
  field("result").hidden = true;
  field("key").value = field("url").value = "";
  field("register").querySelector("button").disabled = false;
}
field("clear").onclick = clearSecret;
window.addEventListener("pagehide", clearSecret);
for (const form of document.forms) {
  form.onsubmit = async event => {
    event.preventDefault();
    const register = form.id === "register";
    const button = form.querySelector("button");
    const status = form.querySelector("[role=status]");
    if (button.disabled) return;
    button.disabled = true;
    status.textContent = "正在提交…";
    try {
      const body = register ? { name: field("name").value.trim() } :
        { name: field("user").value.trim(), password: field("password").value, confirm: field("confirm").value };
      const response = await fetch("/api/" + form.id, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const data = await response.json();
      if (!response.ok) { status.textContent = data.error || "服务不可用，请联系管理员。"; return; }
      if (register) {
        field("url").value = data.origin;
        field("key").value = data.password;
        field("result").hidden = false;
        status.textContent = "账号已创建，容器正在启动。请保存登录信息，稍后连接。";
      } else {
        if (field("url").value.startsWith("https://" + body.name + ".")) clearSecret();
        status.textContent = "账号已注销，容器正在移除。";
      }
      if (register) field("name").value = ""; else form.reset();
    } catch { status.textContent = "连接中断，请联系管理员确认账号状态。"; }
    finally {
      field("password").value = "";
      button.disabled = register && !field("result").hidden;
    }
  };
}

