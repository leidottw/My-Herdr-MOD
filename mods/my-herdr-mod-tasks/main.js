import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, appHome, checking, exec, focused, hc, layout, readTextFile, terminals, theme, window } from "herdr";
import { UPDATE_INTERVAL, Updates } from "./updates.js";

const GROUPS = [
  ["in_progress", "進行中", "◐", "working"],
  ["pending", "待處理", "○", "muted"],
  ["completed", "已完成", "✓", "done"],
];

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const result = find(child, id);
    if (result) return result;
  }
  return null;
}

function selectedAgent() {
  const focus = focused();
  const address = focus?.terminal ?? focus?.agent;
  if (!address) return null;
  const terminal = terminals().find(item => item.address === address && item.state === "live");
  if (!terminal) return null;
  const agent = agents().find(item => item.address === address);
  const report = terminal.report;
  if (!agent && !terminal.program?.agent && !report?.app) return null;
  const program = agent?.app || report?.app || terminal.program?.key || agent?.program?.key;
  const app = { codex: "codex", claude: "claude", "claude-code": "claude" }[program];
  const split = address.lastIndexOf("/");
  return {
    address,
    machine: split < 0 ? null : address.slice(0, split),
    name: agent?.title || terminal.name || agent?.program?.name || terminal.program?.name || address,
    app,
    pid: terminal.foreground?.pid ?? terminal.pid,
    argv: terminal.foreground?.argv ?? terminal.argv,
    session: terminal.labels?.["herdr.tasks.session"] ?? report?.session_id,
    published: terminal.labels?.["herdr.tasks"],
  };
}

function focusedMachine() {
  const focus = focused();
  const address = focus?.terminal ?? focus?.agent;
  if (!address) return null;
  const split = address.lastIndexOf("/");
  return split < 0 ? null : address.slice(0, split);
}

function publishedTasks(value) {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every(task =>
      typeof task?.title === "string" && task.title.trim() &&
      GROUPS.some(([status]) => status === task.status)) ? parsed : null;
  } catch {
    return null;
  }
}

function publishPrompt(address) {
  const terminalId = address.slice(address.lastIndexOf("/") + 1);
  const commands = terminalId === address
    ? `請執行 hc label ${terminalId}。`
    : `在終端所在的電腦執行 hc label ${terminalId}。若從 Herdr 視窗所在的電腦執行，請用完整位址 ${address}。`;
  return [
    "請把目前這項工作的實際任務和進度同步到 Herdr 右側的 Tasks 面板。",
    `這次選取的 Herdr 終端是 ${address}。${commands}`,
    "傳入一個 herdr.tasks=<JSON 陣列> 的參數。請依目前 shell 的語法保留 JSON 內的引號。",
    "每個項目包含 title 和 status，status 使用 pending、in_progress 或 completed。請列出所有仍相關的項目，包含已完成的，並在狀態變更時重新發布完整清單。",
    `例如：hc label ${terminalId} 'herdr.tasks=[{"title":"檢查現有設定","status":"completed"},{"title":"驗證修改","status":"pending"}]'`,
  ].join("\n");
}

function isVisible() {
  if (checking() || window()?.visible === false) return false;
  const root = layout();
  const panel = find(root, "panel");
  return panel && !panel.hidden && find(panel, "panel-body")?.active === "tasks";
}

function encodePowerShell(command) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const bytes = [];
  for (let i = 0; i < command.length; i++) {
    const code = command.charCodeAt(i);
    bytes.push(code & 255, code >>> 8);
  }
  let encoded = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const word = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    encoded += alphabet[word >>> 18] + alphabet[(word >>> 12) & 63];
    encoded += i + 1 < bytes.length ? alphabet[(word >>> 6) & 63] : "=";
    encoded += i + 2 < bytes.length ? alphabet[word & 63] : "=";
  }
  return encoded;
}

async function runTaskReader(target, context, readScript) {
  const options = { on: target.machine, timeout: 5500 };
  const powershell = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned"];
  if (!target.machine && window()?.platform === "windows") {
    const code = encodePowerShell(`& '${(appHome() + "/mods/my-herdr-mod-tasks/read-tasks.ps1").replaceAll("'", "''")}' -Context '${context.replaceAll("'", "''")}'`);
    return exec("powershell.exe", [...powershell, "-EncodedCommand", code], options);
  }
  const args = ["-c", await readScript("read-tasks.sh"), "read-tasks", context];
  try {
    const response = await exec("/bin/bash", args, options);
    if (!target.machine || response.code === 0) return response;
  } catch (error) {
    if (!target.machine) throw error;
  }
  const script = await readScript("read-tasks.ps1");
  const code = encodePowerShell(`& {\n${script}\n} -Context '${context.replaceAll("'", "''")}'`);
  return exec("powershell.exe", [...powershell, "-EncodedCommand", code], options);
}

export default class Tasks extends View {
  init(_props, cx) {
    this.result = null;
    this.refreshing = null;
    this.requests = new Map();
    this.updates = new Updates();
    cx.timer.every(4000, (next) => this.refresh(next));
    if (!checking()) {
      this.updates.check(cx);
      cx.timer.every(UPDATE_INTERVAL, (next) => this.updates.check(next));
      cx.timer.every(2000, (next) => { this.updates.progress(next); this.updates.syncMachines(next); });
    }
  }

  refresh(cx, target = selectedAgent()) {
    if (!isVisible() || !target?.app || publishedTasks(target.published)) return;
    const key = JSON.stringify([target.address, target.pid, target.session, target.app]);
    if (this.refreshing === key) return;
    const request = {};
    this.refreshing = key;
    this.request = request;
    cx.spawn(async (next) => {
      let data;
      try {
        this.scripts ??= {};
        const readScript = async (name) => {
          const code = this.scripts[name] ??= await readTextFile(appHome() + "/mods/my-herdr-mod-tasks/" + name);
          if (!code) throw new Error("Task reader missing");
          return code;
        };
        const context = JSON.stringify({
          app: target.app, pid: target.pid, argv: target.argv, session: target.session,
        });
        const response = await runTaskReader(target, context, readScript);
        if (response.code !== 0) throw new Error("Task reader failed");
        data = JSON.parse(response.stdout);
      } catch {
        data = { source: "error", tasks: null };
      }
      if (this.request !== request) return;
      this.result = { ...data, key };
      this.refreshing = null;
      next.notify();
    });
  }

  askAgent(cx, target) {
    const current = selectedAgent();
    if (checking() || current?.address !== target.address || current.pid !== target.pid) return;
    const key = JSON.stringify([target.address, target.pid]);
    if (this.requests.get(key) === "sending") return;
    this.requests.set(key, "sending");
    cx.notify();
    cx.spawn(async (next) => {
      let status;
      try {
        const response = await hc(["send", "--json", "--", target.address, publishPrompt(target.address)]);
        if (response.code !== 0) {
          status = "unconfirmed";
        } else {
          const delivery = JSON.parse(response.stdout);
          status = delivery.sent === false ? "refused" : "sent";
        }
      } catch {
        status = "unconfirmed";
      }
      this.requests.set(key, status);
      next.notify();
    });
  }

  render(cx) {
    const t = theme();
    const target = selectedAgent();
    const key = target && JSON.stringify([target.address, target.pid, target.session, target.app]);
    const published = publishedTasks(target?.published);
    const result = this.result?.key === key ? this.result : null;
    if (target?.app && !published && !result && isVisible()) this.refresh(cx, target);
    const items = published ?? result?.tasks;
    const complete = items?.filter(task => task.status === "completed").length ?? 0;
    const empty = !target ? "選取一個 agent，就能在這裡查看任務。"
      : !target.app && !published ? "這個 agent 尚未提供可讀取的任務清單。"
      : result?.source === "unlinked" ? "尚未能配對這個 agent 的任務資料。"
      : result?.source === "error" ? "目前無法讀取任務，下次更新時會重試。"
      : !result && !published ? "正在讀取任務…"
      : "這個 agent 目前沒有任務清單。";
    const header = v_flex().px(14).py(11).gap(5).flex_none().border_b(1).border_color(t.border)
      .child(h_flex().items_center().justify_between().gap(8)
        .child(div().font_semibold().text_color(t.foreground).child("Tasks"))
        .when(Boolean(items?.length), el => el.child(div().text_size(11).text_color(t.muted).child(`${complete} / ${items.length} 已完成`))))
      .when(Boolean(target), el => el.child(h_flex().items_center().gap(8)
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(target.name))
        .child(div().max_w(140).truncate().text_size(11).text_color(t.muted).tooltip(target.address).child(target.address))));
    const activeMachine = target ? target.machine : focusedMachine();
    const upgradeBanner = this.updates.renderUpgradeBanner(t, activeMachine);
    const installHint = this.updates.renderInstallHint(t, activeMachine);
    const body = v_flex().id("tasks-scroll").flex_1().min_h(0).px(14).py(10).gap(12).overflow_y_scrollbar();
    if (!items?.length) {
      body.child(div().text_size(12).text_color(t.muted).child(empty));
      if (installHint) body.child(installHint);
      if (target && (result || !target.app || published)) {
        const state = this.requests.get(JSON.stringify([target.address, target.pid]));
        const sending = state === "sending";
        const message = state === "sent" ? "已送出，等待 agent 發布任務清單。"
          : state === "refused" ? "Herdr 未送出請求。請確認 agent 可接收訊息後再試。"
          : state === "unconfirmed" ? "無法確認是否送達。請先查看 agent 的終端再重試。"
          : "";
        body.child(div().id("ask-agent-for-tasks").self_start().px(8).py(5).rounded(6)
          .bg(t.raised).text_color(sending ? t.muted : t.foreground)
          .when(!sending, el => el.cursor_pointer().hover(style => style.bg(t.hover))
            .on_click((_event, cx) => this.askAgent(cx, target)))
          .child(sending ? "正在送出…" : state === "sent" ? "再次請 agent 更新任務" : "請 agent 更新任務"))
          .when(Boolean(message), el => el.child(div().text_size(12).text_color(t.muted).child(message)));
      }
    } else {
      if (installHint) body.child(installHint);
      for (const [status, label, icon, color] of GROUPS) {
        const group = items.filter(task => task.status === status);
        if (!group.length) continue;
        body.child(v_flex().gap(5)
          .child(div().text_size(11).font_semibold().text_color(t.muted).child(`${label} · ${group.length}`))
          .children(group.map(task => h_flex().items_start().gap(8).py(3)
            .child(div().w(14).flex_none().text_color(t[color]).child(icon))
            .child(div().min_w(0).flex_1().text_color(status === "completed" ? t.muted : t.foreground).child(task.title)))));
      }
    }
    return v_flex().size_full().min_h(0).bg(t.chrome).text_size(13)
      .when(Boolean(upgradeBanner), el => el.child(upgradeBanner))
      .child(header)
      .child(body);
  }
}
