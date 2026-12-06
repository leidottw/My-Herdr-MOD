import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const normalize = (p) => fs.realpathSync.native(p).replace(/^\\\\\?\\/, "");
const fixture = fs.mkdtempSync(path.join(normalize(os.tmpdir()), "my-herdr-mod-ci-"));
const origin = path.join(fixture, "origin");
const checkout = path.join(fixture, "source with spaces");
const home = path.join(fixture, "app home");
const bin = path.join(fixture, "bin");
const repositoryUrl = "https://github.com/example/my-herdr-mod.git";
const windows = process.platform === "win32" || process.argv.includes("--powershell");
const host = process.env.MY_HERDR_TEST_POWERSHELL ?? "powershell.exe";
const env = {
  ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, HERDR_APP_HOME: home,
  MY_HERDR_MOD_CHECKOUT: checkout, MY_HERDR_MOD_REPO: origin, MY_HERDR_TEST_WINDOW: "closed",
  GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`, GIT_CONFIG_VALUE_0: repositoryUrl,
};
if (process.platform === "win32") {
  // Node launches Windows PowerShell indirectly. Let it rebuild its module
  // path instead of inheriting PowerShell 7 modules from the Actions shell.
  for (const name of Object.keys(env)) {
    if (name.toUpperCase() === "PSMODULEPATH") delete env[name];
  }
}
const shared = path.join(home, "shared.json");
const state = path.join(home, ".my-herdr-mod");
const modFile = "mods/my-herdr-mod-tabs/main.js";
const json = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

function call(command, args, { cwd = repo, input, check = true, extraEnv = {} } = {}) {
  const result = spawnSync(command, args, { cwd, input, env: { ...env, ...extraEnv }, encoding: "utf8", timeout: 30000 });
  if (check) assert.equal(result.status, 0, `${command}: ${result.error ?? result.stderr}\n${result.stdout}`);
  return result;
}

function git(...args) { return call("git", args, { cwd: origin }).stdout.trim(); }
function deploy(operation, revision) {
  if (windows) {
    const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File", path.join(checkout, "deploy.ps1"), operation, "-HerdrHome", home];
    if (revision) args.push("-Revision", revision);
    return call(host, args, { cwd: checkout }).stdout;
  }
  return call("/bin/bash", [path.join(checkout, "deploy.sh"), "--home", home, operation, ...(revision ? ["--revision", revision] : [])], { cwd: checkout }).stdout;
}

function makeHerdrFixture() {
  if (process.platform === "win32") {
    const output = path.join(bin, "herdr-app.exe");
    const compile = `
$source = @'
using System;
using System.IO;
public class FakeHerdr {
 public static int Main(string[] args) {
  if (args.Length != 4 || args[0] != "do" || args[1] != "layout.switch" || args[2] != "--name") return 3;
  if (Environment.GetEnvironmentVariable("MY_HERDR_TEST_WINDOW") == "closed") {
   Console.Error.WriteLine("herdr-app: no Herdr window at fixture (os error 2)"); return 2;
  }
  File.AppendAllText(Path.Combine(Environment.GetEnvironmentVariable("HERDR_APP_HOME"), "switch.log"), args[3] + Environment.NewLine);
  return 0;
 }
}
'@
Add-Type -TypeDefinition $source -OutputAssembly $env:MY_HERDR_TEST_CLI -OutputType ConsoleApplication
`;
    call(host, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(compile, "utf16le").toString("base64")],
      { extraEnv: { MY_HERDR_TEST_CLI: output } });
  } else {
    fs.writeFileSync(path.join(bin, "herdr-app"), `#!/bin/sh
[ "$1" = do ] && [ "$2" = layout.switch ] && [ "$3" = --name ] || exit 3
if [ "$MY_HERDR_TEST_WINDOW" = closed ]; then
    echo 'herdr-app: no Herdr window at fixture (os error 2)' >&2
    exit 2
fi
printf '%s\\n' "$4" >> "$HERDR_APP_HOME/switch.log"
`, { mode: 0o755 });
  }
}

try {
  for (const directory of [bin, home, origin]) fs.mkdirSync(directory);
  makeHerdrFixture();
  fs.writeFileSync(shared, JSON.stringify({ layout: "main", other: { zoom: 1 } }));
  for (const file of ["README.md", "agent-hooks.sh", "agent-hooks.ps1", "deploy.sh", "deploy.ps1", "install.sh", "install.ps1", "layouts", "mods"]) {
    fs.cpSync(path.join(repo, file), path.join(origin, file), { recursive: true });
  }
  git("init", "-b", "main");
  git("config", "user.email", "ci@example.invalid");
  git("config", "user.name", "My Herdr MOD test");
  git("config", "commit.gpgsign", "false");
  git("add", "--all");
  git("commit", "-m", "Create test release");
  const original = git("rev-parse", "HEAD");
  const release = path.join(fixture, "release");
  if (!windows) {
    call("/bin/bash", [path.join(repo, "release.sh"), original, release, repositoryUrl], { cwd: origin });
    for (const installer of ["install.sh", "install.ps1"]) {
      const contents = fs.readFileSync(path.join(release, installer), "utf8");
      assert.ok(contents.includes(repositoryUrl));
      assert.ok(contents.includes(original));
    }
    const checksums = fs.readFileSync(path.join(release, "SHA256SUMS.txt"), "utf8").trim().split("\n");
    assert.equal(checksums.length, 4);
    for (const row of checksums) {
      const [expected, file] = row.split(/\s+/);
      assert.equal(createHash("sha256").update(fs.readFileSync(path.join(release, file))).digest("hex"), expected);
    }
  }

  if (windows) {
    call(host, ["-NoProfile", "-NonInteractive", "-Command", "Invoke-Expression ([IO.File]::ReadAllText($env:MY_HERDR_TEST_INSTALLER))"],
      { extraEnv: { MY_HERDR_TEST_INSTALLER: path.join(repo, "install.ps1") } });
  } else {
    call("/bin/bash", ["-s", "--", origin], { input: fs.readFileSync(path.join(repo, "install.sh")) });
  }
  assert.deepEqual(json(shared), { layout: "my-herdr-mod", other: { zoom: 1 } });
  assert.equal(normalize(json(path.join(state, "update-source.json")).checkout), normalize(checkout));
  assert.equal(call("git", ["-C", checkout, "rev-parse", "HEAD"]).stdout.trim(), original);
  assert.match(deploy("status"), /matches this checkout/);

  fs.appendFileSync(path.join(origin, modFile), "\n// approved update\n");
  git("add", modFile);
  git("commit", "-m", "Publish approved revision");
  const approved = git("rev-parse", "HEAD");

  const source = fs.readFileSync(path.join(repo, "mods/my-herdr-mod-tasks/updates.js"), "utf8")
    .replace(/\r\n/g, "\n").replace(/^import .*;\n/gm, "").replace(/^export /gm, "");
  const commands = [];
  const deployCalls = [];
  const probeCalls = [];
  const remoteInstallCalls = [];
  const uninstallCalls = [];
  const remoteHomes = new Map();
  let machineList = [{ name: null, layout: "ready" }];
  const jobs = [];
  const values = new Map();
  const makeEl = () => {
    const data = { id: null, textColor: null, children: [] };
    const el = new Proxy(data, {
      get(target, prop) {
        if (prop === "_id") return target.id;
        if (prop === "_textColor") return target.textColor;
        if (prop === "_children") return target.children;
        if (prop === "id") return (value) => { target.id = value; return el; };
        if (prop === "text_color") return (value) => { target.textColor = value; return el; };
        if (prop === "child") return (child) => { if (child !== null && child !== undefined) target.children.push(child); return el; };
        if (prop === "children") return (items) => { target.children.push(...items); return el; };
        if (prop === "when") return (cond, fn) => { if (cond) fn(el); return el; };
        return () => el;
      },
    });
    return el;
  };
  const findById = (node, id) => {
    if (!node || typeof node !== "object") return null;
    if (node._id === id) return node;
    for (const child of node._children ?? []) {
      const found = findById(child, id);
      if (found) return found;
    }
    return null;
  };
  const sandbox = {
    div: makeEl,
    h_flex: makeEl,
    v_flex: makeEl,
    svg: makeEl,
    appHome: () => home,
    machines: () => machineList,
    window: () => ({ platform: windows ? "windows" : "macos" }),
    localStorage: { getItem: (key) => values.get(key), setItem: (key, value) => values.set(key, value) },
    readTextFile: async (file) => fs.readFileSync(file, "utf8"),
    exec: async (command, args, options) => {
      if (command === "/bin/bash" && args[0] === "-c" && args[1]?.startsWith("printf %s ")) {
        probeCalls.push({ command, on: options?.on ?? null });
        if (process.platform === "win32") return { code: 1, stdout: "", stderr: "bash not available" };
        return { code: 0, stdout: remoteHomes.get(options?.on) ?? "", stderr: "" };
      }
      if (command === "powershell.exe" && args.includes("-Command")) {
        probeCalls.push({ command, on: options?.on ?? null });
        return { code: 0, stdout: `${remoteHomes.get(options?.on) ?? ""}\r\n`, stderr: "" };
      }
      if ((command === "/bin/bash" || command === "powershell.exe") &&
          (args.includes("uninstall") || args.includes("disable-hooks"))) {
        uninstallCalls.push({ command, args, on: options?.on ?? null, timeout: options?.timeout ?? null });
        return { code: 0, stdout: "", stderr: "" };
      }
      if ((command === "/bin/bash" && ((args[0] === "-c" && args[2] === "remote-install") || args.includes("enable-hooks"))) ||
          (command === "powershell.exe" && (args.includes("-EncodedCommand") || args.includes("enable-hooks")))) {
        remoteInstallCalls.push({ command, args, on: options?.on ?? null });
        return { code: 0, stdout: "", stderr: "" };
      }
      if (command === "/bin/bash" || command === "powershell.exe") {
        commands.push(args);
        deployCalls.push({ command, args, on: options?.on ?? null, timeout: options?.timeout ?? null });
        return { code: 0 };
      }
      const result = call(command, args, { check: false });
      return { code: result.status, stdout: result.stdout, stderr: result.stderr };
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(source + "\nthis.Updates = Updates; this.findUpdate = findUpdate;", sandbox);
  const cx = { notify() {}, spawn(fn) { jobs.push(fn(cx)); } };
  const updates = new sandbox.Updates();
  updates.check(cx);
  await Promise.all(jobs.splice(0));
  assert.equal(updates.offer?.revision, approved);
  assert.equal(updates.hasUpdate(null), true);
  assert.equal(updates.hasUpdate("remote-box"), true);
  const configBtn = updates.renderConfigButton({}, null);
  assert.equal(configBtn._textColor, "#facc15");
  assert.equal(configBtn._children.length, 1);
  assert.ok(!configBtn._children.includes("Config"));
  assert.equal(updates.renderConfigMenu({}, null), null);
  updates.toggleConfigMenu(cx, true);
  const localMenu = updates.renderConfigMenu({}, null);
  assert.equal(localMenu?._id, "tasks-config-menu");
  assert.equal(findById(localMenu, "apply-update")?._textColor, "#facc15");
  assert.deepEqual(Array.from(updates.renderInstallHint({}, null)?._children ?? [], item => item._id), ["remote-install-local"]);
  assert.equal(updates.renderInstallHint({}, "remote-box"), null);
  assert.equal(commands.length, 0);
  updates.later(cx);
  assert.equal(updates.hasUpdate(null), false);
  assert.notEqual(updates.renderConfigButton({}, null)._textColor, "#facc15");
  assert.equal(findById(updates.renderConfigMenu({}, null), "apply-update"), null);
  assert.deepEqual(Array.from(updates.renderInstallHint({}, null)?._children ?? [], item => item._id), ["remote-install-local"]);
  updates.toggleConfigMenu(cx, false);
  updates.check(cx);
  await Promise.all(jobs.splice(0));
  assert.equal(updates.offer, null);
  assert.equal(commands.length, 0);
  values.clear();
  updates.check(cx);
  await Promise.all(jobs.splice(0));
  updates.apply(cx);
  await Promise.all(jobs.splice(0));
  assert.equal(commands.length, 1);
  assert.ok(commands[0].includes(windows ? "-Background" : "--background"));
  assert.equal(commands[0].at(-1), approved);

  fs.appendFileSync(path.join(origin, modFile), "\n// newer unapproved update\n");
  git("add", modFile);
  git("commit", "-m", "Publish newer revision");
  deploy("update", approved);
  assert.equal(call("git", ["-C", checkout, "rev-parse", "HEAD"]).stdout.trim(), approved);
  const installed = fs.readFileSync(path.join(home, modFile), "utf8");
  assert.match(installed, /approved update/);
  assert.doesNotMatch(installed, /newer unapproved update/);
  assert.equal(json(path.join(state, "update-status.json")).status, "completed");
  updates.progress(cx);
  await Promise.all(jobs.splice(0));
  assert.equal(updates.job, null);

  env.MY_HERDR_TEST_WINDOW = "open";
  deploy("install");
  assert.equal(fs.readFileSync(path.join(home, "switch.log"), "utf8").trim(), "my-herdr-mod");
  env.MY_HERDR_TEST_WINDOW = "closed";
  deploy("uninstall");
  assert.equal(json(shared).layout, "main");
  assert.ok(!fs.existsSync(path.join(home, "layouts/my-herdr-mod.json")));

  const publishedCheckout = path.join(fixture, "published source");
  env.MY_HERDR_MOD_CHECKOUT = publishedCheckout;
  delete env.MY_HERDR_MOD_REPO;
  git("tag", "-a", "v0.2.0", approved, "-m", "Release v0.2.0");
  if (windows) {
    fs.mkdirSync(release);
    const installer = path.join(release, "install.ps1");
    fs.writeFileSync(installer, fs.readFileSync(path.join(repo, "install.ps1"), "utf8")
      .replace("$releaseRepo = ''", `$releaseRepo = '${repositoryUrl}'`)
      .replace("$releaseRevision = ''", `$releaseRevision = '${original}'`));
    call(host, ["-NoProfile", "-NonInteractive", "-Command", "Invoke-Expression ([IO.File]::ReadAllText($env:MY_HERDR_TEST_INSTALLER))"],
      { extraEnv: { MY_HERDR_TEST_INSTALLER: installer } });
  } else {
    call("/bin/bash", [], { input: fs.readFileSync(path.join(release, "install.sh")) });
  }
  assert.equal(call("git", ["-C", publishedCheckout, "rev-parse", "HEAD"]).stdout.trim(), original);
  assert.equal(json(path.join(state, "update-source.json")).releaseRepo, repositoryUrl);
  const exec = sandbox.exec;
  sandbox.exec = async (command, args, options) => command.startsWith("curl")
    ? { code: 0, stdout: '{"tag_name":"v0.2.0"}' }
    : exec(command, args, options);
  const publishedOffer = await sandbox.findUpdate(json(path.join(state, "update-source.json")));
  assert.equal(publishedOffer?.revision, approved);
  const args = windows ? ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File",
    path.join(publishedCheckout, "deploy.ps1"), "update", "-Revision", approved]
    : [path.join(publishedCheckout, "deploy.sh"), "update", "--revision", approved];
  if (process.platform === "win32") args.push("-Background");
  if (!windows) args.splice(2, 0, "--background");
  call(windows ? host : "/bin/bash", args);
  for (let attempt = 0; attempt < 120; attempt++) {
    const file = path.join(state, "update-status.json");
    if (fs.existsSync(file) && json(file).status === "completed") break;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  assert.equal(json(path.join(state, "update-status.json")).status, "completed");
  assert.equal(call("git", ["-C", publishedCheckout, "rev-parse", "HEAD"]).stdout.trim(), approved);

  const remoteHome = path.join(fixture, "remote home");
  const remoteState = path.join(remoteHome, ".my-herdr-mod");
  const remoteCheckout = path.join(fixture, "remote source");
  const uninstalledHome = path.join(fixture, "uninstalled home");
  fs.mkdirSync(remoteState, { recursive: true });
  fs.mkdirSync(uninstalledHome, { recursive: true });
  call("git", ["clone", "--quiet", origin, remoteCheckout]);
  call("git", ["-C", remoteCheckout, "reset", "--quiet", "--hard", original]);
  const latest = git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(remoteState, "update-source.json"), JSON.stringify({ checkout: remoteCheckout, releaseRepo: "" }));
  remoteHomes.set("remote-box", remoteHome);
  remoteHomes.set("uninstalled-box", uninstalledHome);

  values.clear();
  commands.length = 0;
  deployCalls.length = 0;
  probeCalls.length = 0;
  machineList = [
    { name: null, layout: "ready" },
    { name: "remote-box", layout: "loading" },
    { name: "uninstalled-box", layout: "ready" },
  ];
  updates.syncMachines(cx);
  await Promise.all(jobs.splice(0));
  assert.ok(!probeCalls.some(entry => entry.on === "remote-box"));
  assert.ok(probeCalls.some(entry => entry.on === "uninstalled-box"));
  assert.equal(updates.offer, null);
  assert.equal(updates.hasUpdate(null), false);
  assert.deepEqual(Array.from(updates.installs, item => [item.key, item.mode]), [
    ["local", "hooks"],
    ["uninstalled-box", "install"],
  ]);

  machineList = [
    { name: null, layout: "ready" },
    { name: "remote-box", layout: "ready" },
    { name: "uninstalled-box", layout: "ready" },
  ];
  updates.syncMachines(cx);
  await Promise.all(jobs.splice(0));
  if (process.platform === "win32") {
    assert.ok(probeCalls.some(entry => entry.on === "remote-box" && entry.command === "powershell.exe"));
  } else {
    assert.ok(probeCalls.some(entry => entry.on === "remote-box" && entry.command === "/bin/bash"));
  }
  assert.equal(updates.offer, null);
  assert.equal(updates.hasUpdate(null), false);
  assert.equal(updates.hasUpdate("remote-box"), true);
  assert.notEqual(updates.renderConfigButton({}, null)._textColor, "#facc15");
  assert.equal(updates.renderConfigButton({}, "remote-box")._textColor, "#facc15");
  assert.deepEqual(Array.from(updates.installs, item => [item.key, item.mode]), [
    ["local", "hooks"],
    ["remote-box", "update"],
    ["uninstalled-box", "install"],
  ]);
  assert.equal(updates.installs.find(item => item.machine === "remote-box")?.revision, latest);
  assert.deepEqual(Array.from(updates.renderInstallHint({}, null)?._children ?? [], item => item._id), ["remote-install-local"]);
  assert.equal(updates.renderInstallHint({}, "remote-box"), null);
  assert.deepEqual(Array.from(updates.renderInstallHint({}, "uninstalled-box")?._children ?? [], item => item._id), ["remote-install-uninstalled-box"]);
  updates.toggleConfigMenu(cx, true);
  const remoteUpdateMenu = updates.renderConfigMenu({}, "remote-box");
  assert.equal(findById(remoteUpdateMenu, "install-remote-remote-box")?._textColor, "#facc15");
  updates.toggleConfigMenu(cx, false);

  updates.dismissInstall(cx, "remote-box");
  assert.deepEqual(Array.from(updates.installs, item => [item.key, item.mode]), [
    ["local", "hooks"],
    ["uninstalled-box", "install"],
  ]);
  updates.check(cx);
  await Promise.all(jobs.splice(0));
  assert.ok(!updates.installs.some(item => item.machine === "remote-box"));

  values.clear();
  updates.check(cx);
  await Promise.all(jobs.splice(0));
  assert.equal(updates.installs.find(item => item.machine === "remote-box")?.mode, "update");
  assert.equal(updates.installs.find(item => item.machine === "remote-box")?.revision, latest);

  const normalExec = sandbox.exec;
  sandbox.exec = async (command, args, options) => {
    const reply = await normalExec(command, args, options);
    if ((command === "/bin/bash" || command === "powershell.exe") && options?.on === "remote-box" && args.includes("update")) {
      return { code: 1, stdout: "", stderr: "fatal: mock update failure\n" };
    }
    return reply;
  };
  updates.installRemote(cx, "remote-box");
  await Promise.all(jobs.splice(0));
  sandbox.exec = normalExec;
  assert.equal(deployCalls.length, 1);
  assert.equal(deployCalls[0].on, "remote-box");
  assert.equal(deployCalls[0].timeout, 120000);
  assert.ok(!deployCalls[0].args.includes("--background") && !deployCalls[0].args.includes("-Background"));
  assert.equal(updates.installing.length, 0);
  const failedRemote = updates.installs.find(item => item.machine === "remote-box");
  assert.equal(failedRemote?.mode, "update");
  assert.equal(failedRemote?.failed, true);
  assert.equal(failedRemote?.error, "fatal: mock update failure");

  updates.installRemote(cx, "remote-box");
  await Promise.all(jobs.splice(0));
  assert.equal(deployCalls.length, 2);
  assert.equal(deployCalls[1].on, "remote-box");
  assert.equal(deployCalls[1].timeout, 120000);
  assert.ok(!deployCalls[1].args.includes("--background") && !deployCalls[1].args.includes("-Background"));
  assert.equal(deployCalls[1].args.at(-1), latest);
  assert.equal(updates.installing.length, 0);
  assert.ok(!updates.installs.some(item => item.machine === "remote-box"));

  call("git", ["-C", remoteCheckout, "reset", "--quiet", "--hard", latest]);
  updates.syncMachines(cx);
  await Promise.all(jobs.splice(0));
  assert.deepEqual(Array.from(updates.installs, item => [item.key, item.mode]), [
    ["local", "hooks"],
    ["remote-box", "hooks"],
    ["uninstalled-box", "install"],
  ]);

  updates.installRemote(cx, "remote-box");
  await Promise.all(jobs.splice(0));
  assert.equal(remoteInstallCalls.length, 1);
  assert.equal(remoteInstallCalls[0].on, "remote-box");
  assert.ok(remoteInstallCalls[0].args.includes("enable-hooks"));

  updates.installRemote(cx, null);
  await Promise.all(jobs.splice(0));
  assert.equal(remoteInstallCalls.length, 2);
  assert.equal(remoteInstallCalls[1].on, null);
  assert.ok(remoteInstallCalls[1].args.includes("enable-hooks"));
  fs.writeFileSync(path.join(state, "agent-hooks.json"), JSON.stringify({ codex: {} }));
  assert.deepEqual(Array.from(updates.installs, item => item.machine), ["uninstalled-box"]);

  fs.writeFileSync(path.join(remoteState, "agent-hooks.json"), JSON.stringify({ codex: {} }));
  updates.dismissInstall(cx, "uninstalled-box");
  assert.equal(updates.installs.length, 0);
  updates.check(cx);
  await Promise.all(jobs.splice(0));
  assert.equal(updates.installs.length, 0);

  values.clear();
  updates.check(cx);
  await Promise.all(jobs.splice(0));
  assert.deepEqual(Array.from(updates.installs, item => item.machine), ["uninstalled-box"]);
  updates.installRemote(cx, "uninstalled-box");
  await Promise.all(jobs.splice(0));
  assert.equal(remoteInstallCalls.length, 3);
  assert.equal(remoteInstallCalls[2].on, "uninstalled-box");
  assert.equal(updates.installing.length, 0);
  assert.equal(updates.installs.length, 0);
  if (process.platform === "win32") {
    assert.equal(remoteInstallCalls[2].command, "powershell.exe");
    const decoded = Buffer.from(remoteInstallCalls[2].args.at(-1), "base64").toString("utf16le");
    assert.match(decoded, new RegExp(repositoryUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.ok(decoded.includes(approved));
    assert.ok(decoded.includes("MY_HERDR_MOD_ENABLE_HOOKS = '1'"));
  } else {
    assert.equal(remoteInstallCalls[2].command, "/bin/bash");
    assert.equal(remoteInstallCalls[2].args[2], "remote-install");
    assert.equal(remoteInstallCalls[2].args[3], repositoryUrl);
    assert.equal(remoteInstallCalls[2].args[4], repositoryUrl);
    assert.equal(remoteInstallCalls[2].args[5], approved);
    assert.ok(remoteInstallCalls[2].args[6].includes("MY_HERDR_MOD_ENABLE_HOOKS"));
  }

  updates.check(cx);
  await Promise.all(jobs.splice(0));
  updates.toggleConfigMenu(cx, true);
  assert.ok(findById(updates.renderConfigMenu({}, "remote-box"), "uninstall-hooks-remote-box"));
  assert.ok(findById(updates.renderConfigMenu({}, null), "uninstall-hooks-local"));
  assert.ok(findById(updates.renderConfigMenu({}, "uninstalled-box"), "uninstall-desktop-mod"));
  assert.equal(findById(updates.renderConfigMenu({}, "uninstalled-box"), "uninstall-hooks-uninstalled-box"), null);

  const execBeforeUninstall = sandbox.exec;
  sandbox.exec = async (command, args, options) => {
    const reply = await execBeforeUninstall(command, args, options);
    if ((command === "/bin/bash" || command === "powershell.exe") && options?.on === "remote-box" && args.includes("uninstall")) {
      return { code: 1, stdout: "", stderr: "mock uninstall failure\n" };
    }
    if ((command === "/bin/bash" || command === "powershell.exe") && !options?.on && args.includes("uninstall")) {
      return { code: 1, stdout: "", stderr: "mock desktop uninstall failure\n" };
    }
    return reply;
  };
  updates.confirmUninstall(cx, "remote-box", true);
  assert.equal(updates.managedHooks.get("remote-box")?.confirming, true);
  updates.toggleConfigMenu(cx, false);
  assert.equal(updates.managedHooks.get("remote-box")?.confirming, false);
  updates.toggleConfigMenu(cx, true);
  updates.uninstallHooks(cx, "remote-box");
  await Promise.all(jobs.splice(0));
  assert.equal(updates.managedHooks.get("remote-box")?.error, "mock uninstall failure");
  assert.equal(updates.managedHooks.get("remote-box")?.busy, false);

  updates.confirmDesktopUninstall(cx, true);
  assert.equal(updates.confirmingDesktopUninstall, true);
  updates.uninstallDesktop(cx);
  await Promise.all(jobs.splice(0));
  sandbox.exec = execBeforeUninstall;
  assert.equal(updates.uninstallingDesktop, false);
  assert.equal(updates.desktopUninstallError, "mock desktop uninstall failure");

  updates.uninstallHooks(cx, "remote-box");
  await Promise.all(jobs.splice(0));
  const remoteUninstallCall = uninstallCalls.find(entry => entry.on === "remote-box" && !entry.error && entry.args.includes("uninstall"));
  assert.ok(remoteUninstallCall);
  assert.ok(!remoteUninstallCall.args.includes("--background") && !remoteUninstallCall.args.includes("-Background"));
  assert.equal(updates.managedHooks.has("remote-box"), false);
  fs.rmSync(path.join(remoteState, "update-source.json"), { force: true });
  fs.rmSync(path.join(remoteState, "agent-hooks.json"), { force: true });
  updates.syncMachines(cx);
  await Promise.all(jobs.splice(0));
  assert.equal(updates.installs.find(item => item.machine === "remote-box")?.mode, "install");

  updates.uninstallHooks(cx, null);
  await Promise.all(jobs.splice(0));
  const localDisableCall = uninstallCalls.find(entry => entry.on === null && entry.args.includes("disable-hooks"));
  assert.ok(localDisableCall);
  assert.equal(updates.managedHooks.has("local"), false);
  assert.equal(updates.installs.find(item => item.key === "local")?.mode, "hooks");

  updates.uninstallDesktop(cx);
  await Promise.all(jobs.splice(0));
  const desktopUninstallCall = uninstallCalls.at(-1);
  assert.equal(desktopUninstallCall.on, null);
  assert.ok(desktopUninstallCall.args.includes("uninstall"));
  assert.ok(desktopUninstallCall.args.includes(windows ? "-Background" : "--background"));
  assert.equal(updates.uninstallingDesktop, true);

  const hookRoot = path.join(fixture, "hook sandbox");
  const hookHome = path.join(hookRoot, "app home");
  const hookCheckout = path.join(hookRoot, "source");
  const fakeCodexHome = path.join(hookRoot, "codex");
  const fakeClaudeHome = path.join(hookRoot, "claude");
  fs.mkdirSync(hookRoot, { recursive: true });
  const hookEnv = {
    HOME: hookRoot,
    USERPROFILE: hookRoot,
    CODEX_HOME: fakeCodexHome,
    CLAUDE_CONFIG_DIR: fakeClaudeHome,
    HERDR_APP_HOME: hookHome,
    MY_HERDR_MOD_CHECKOUT: hookCheckout,
    MY_HERDR_MOD_REPO: origin,
    MY_HERDR_MOD_ENABLE_HOOKS: "1",
  };
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(bin, "codex.cmd"), "@echo off\r\n");
    fs.writeFileSync(path.join(bin, "agy.cmd"), "@echo off\r\n");
  } else {
    const fakeLocalBin = path.join(hookRoot, ".local/bin");
    const fakeNvmBin = path.join(hookRoot, ".nvm/versions/node/v24.0.0/bin");
    fs.mkdirSync(fakeLocalBin, { recursive: true });
    fs.mkdirSync(fakeNvmBin, { recursive: true });
    fs.writeFileSync(path.join(fakeLocalBin, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    fs.writeFileSync(path.join(fakeLocalBin, "agy"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    fs.writeFileSync(path.join(fakeNvmBin, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const toolDir = cmd => path.dirname(call("/bin/sh", ["-c", `command -v ${cmd}`]).stdout.trim());
    hookEnv.PATH = [...new Set([bin, "/usr/bin", "/bin", toolDir("git"), toolDir("jq")])].join(path.delimiter);
    if (windows) {
      fs.writeFileSync(path.join(bin, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      fs.writeFileSync(path.join(bin, "agy"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
  }
  if (windows) {
    call(host, ["-NoProfile", "-NonInteractive", "-Command", "Invoke-Expression ([IO.File]::ReadAllText($env:MY_HERDR_TEST_INSTALLER))"],
      { extraEnv: { ...hookEnv, MY_HERDR_TEST_INSTALLER: path.join(repo, "install.ps1") } });
  } else {
    call("/bin/bash", [], { input: fs.readFileSync(path.join(repo, "install.sh")), extraEnv: hookEnv });
  }
  const hookRegistry = json(path.join(hookHome, ".my-herdr-mod/agent-hooks.json"));
  assert.ok(hookRegistry.codex);
  assert.ok(hookRegistry.agy);
  const agyHookConfig = json(path.join(hookRoot, ".gemini/config/hooks.json"));
  assert.match(agyHookConfig["my-herdr-mod-tasks"].PostToolUse[0].matcher, /update_steps/);
  const codexHookCommand = json(path.join(fakeCodexHome, "hooks.json")).hooks.SessionStart[0].hooks[0].command;
  if (windows) {
    assert.match(Buffer.from(codexHookCommand.split(" ").at(-1), "base64").toString("utf16le"), /sync-tasks/);
  } else {
    assert.ok(hookRegistry.claude);
    const claudeSettings = json(path.join(fakeClaudeHome, "settings.json"));
    const claudeHooks = claudeSettings.hooks;
    const claudeStartHook = claudeHooks.SessionStart.at(-1).hooks[0];
    assert.equal(claudeStartHook.args, undefined);
    assert.match(claudeStartHook.command, /sync-tasks\.sh/);
    assert.match(codexHookCommand, /sync-tasks/);
    assert.match(JSON.stringify(claudeHooks), /sync-tasks/);
    assert.equal(claudeSettings.permissions, undefined);
    assert.deepEqual(claudeSettings.env, { CLAUDE_CODE_ENABLE_TODO_TOOLS: "1" });
  }

  const fakeHcDir = path.join(hookRoot, "hc-bin");
  const labelsFile = path.join(hookRoot, "hc-labels.json");
  const fakeHcJs = path.join(hookRoot, "fake-hc.cjs");
  fs.mkdirSync(fakeHcDir, { recursive: true });
  fs.writeFileSync(labelsFile, "{}");
  fs.writeFileSync(fakeHcJs, `
    const fs = require("fs");
    let args = process.argv.slice(2);
    if (args[0] === "--b64") args = Buffer.from(args[1], "base64").toString("utf8").split("\\0");
    if (args[0] === "--json") args.shift();
    const cmd = args.shift();
    if (args[0] === "--json") args.shift();
    if (args[0] === "--") args.shift();
    const labelsFile = process.env.HERDR_TEST_LABELS;
    const labels = JSON.parse(fs.readFileSync(labelsFile, "utf8"));
    const tid = args.shift();
    const current = labels[tid] || {};
    if (cmd === "get") {
      process.stdout.write(JSON.stringify({ address: tid, labels: current }) + "\\n");
    } else if (cmd === "label") {
      for (const pair of args) {
        const eq = pair.indexOf("=");
        if (eq > 0) current[pair.slice(0, eq)] = pair.slice(eq + 1);
      }
      labels[tid] = current;
      fs.writeFileSync(labelsFile, JSON.stringify(labels));
    }
  `);
  if (process.platform === "win32") {
    call("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Add-Type -TypeDefinition 'using System; using System.Diagnostics; using System.Text; public class Hc { public static int Main(string[] args) { var b64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(string.Join("\\0", args))); var p = new Process(); p.StartInfo.FileName = Environment.GetEnvironmentVariable("HERDR_TEST_NODE"); p.StartInfo.Arguments = "\\"" + Environment.GetEnvironmentVariable("HERDR_TEST_HC_JS") + "\\" --b64 " + b64; p.StartInfo.UseShellExecute = false; p.Start(); p.WaitForExit(); return p.ExitCode; } }' -OutputAssembly '${path.join(fakeHcDir, "hc.exe").replace(/'/g, "''")}' -OutputType ConsoleApplication`,
    ]);
  } else {
    fs.writeFileSync(
      path.join(fakeHcDir, "hc"),
      `#!/bin/sh\nexec "${process.execPath}" "${fakeHcJs}" "$@"\n`,
      { mode: 0o755 },
    );
  }
  const runTaskHook = (agent, event, payload) => {
    const extraEnv = {
      ...hookEnv,
      PATH: [fakeHcDir, hookEnv.PATH || process.env.PATH].join(path.delimiter),
      HC_TERMINAL_ID: "t99",
      HERDR_TEST_LABELS: labelsFile,
      HERDR_TEST_NODE: process.execPath,
      HERDR_TEST_HC_JS: fakeHcJs,
    };
    const reply = windows
      ? call(host, [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "RemoteSigned",
          "-File",
          path.join(hookHome, "mods/my-herdr-mod-tasks/sync-tasks.ps1"),
          "-Agent",
          agent,
          "-Event",
          event,
        ], { input: JSON.stringify(payload), extraEnv })
      : call("/bin/bash", [
          path.join(hookHome, "mods/my-herdr-mod-tasks/sync-tasks.sh"),
          agent,
          event,
        ], { input: JSON.stringify(payload), extraEnv });
    return JSON.parse(reply.stdout.trim());
  };

  fs.writeFileSync(labelsFile, "{}");
  const agySession = "11111111-1111-4111-8111-111111111111";
  const agyStart = runTaskHook("agy", "start", { conversationId: agySession, artifactDirectoryPath: hookRoot });
  const agyContext = agyStart.injectSteps[0].systemMessage.systemMessage;
  assert.match(agyContext, /update_steps/);
  assert.doesNotMatch(agyContext, /herdr-tasks\.(sh|ps1)/);
  fs.writeFileSync(labelsFile, "{}");
  const agyOut = runTaskHook("agy", "update", {
    conversationId: agySession,
    artifactDirectoryPath: hookRoot,
    toolCall: {
      name: "update_steps",
      args: {
        steps: [
          { title: "Step 1", status: "done" },
          { title: "Step 2", status: "in_progress" },
          { title: "Step 3", status: "pending" },
        ],
      },
    },
  });
  assert.deepEqual(agyOut, {});
  let storedLabels = json(labelsFile).t99;
  assert.equal(storedLabels["herdr.tasks.session"], agySession);
  assert.deepEqual(JSON.parse(storedLabels["herdr.tasks"]), [
    { title: "Step 1", status: "completed" },
    { title: "Step 2", status: "in_progress" },
    { title: "Step 3", status: "pending" },
  ]);

  fs.writeFileSync(labelsFile, "{}");
  const codexSession = "22222222-2222-4222-8222-222222222222";
  runTaskHook("codex", "update", {
    session_id: codexSession,
    tool_name: "update_plan",
    tool_input: {
      plan: [
        { step: "Read code", status: "completed" },
        { step: "Patch bug", status: "inProgress" },
      ],
    },
  });
  storedLabels = json(labelsFile).t99;
  assert.equal(storedLabels["herdr.tasks.session"], codexSession);
  assert.deepEqual(JSON.parse(storedLabels["herdr.tasks"]), [
    { title: "Read code", status: "completed" },
    { title: "Patch bug", status: "in_progress" },
  ]);

  fs.writeFileSync(labelsFile, "{}");
  const codexStart = runTaskHook("codex", "start", { session_id: codexSession, transcript_path: "" });
  assert.match(codexStart.hookSpecificOutput.additionalContext, /update_plan/);
  assert.doesNotMatch(codexStart.hookSpecificOutput.additionalContext, /herdr-tasks\.(sh|ps1)/);
  storedLabels = json(labelsFile).t99;
  assert.equal(storedLabels["herdr.tasks.session"], codexSession);
  assert.equal(storedLabels["herdr.tasks"], "[]");

  fs.writeFileSync(labelsFile, "{}");
  const claudeSession = "33333333-3333-4333-8333-333333333333";
  const claudeStart = runTaskHook("claude", "start", { session_id: claudeSession });
  assert.match(claudeStart.hookSpecificOutput.additionalContext, /TaskCreate/);
  assert.match(claudeStart.hookSpecificOutput.additionalContext, /Herdr syncs/);
  assert.doesNotMatch(claudeStart.hookSpecificOutput.additionalContext, /herdr-tasks\.(sh|ps1)/);
  storedLabels = json(labelsFile).t99;
  assert.equal(storedLabels["herdr.tasks.session"], claudeSession);
  assert.equal(storedLabels["herdr.tasks"], "[]");
  runTaskHook("claude", "update", {
    session_id: claudeSession,
    tool_name: "TaskCreate",
    tool_input: { subject: "Inspect config" },
  });
  runTaskHook("claude", "update", {
    session_id: claudeSession,
    tool_name: "TaskUpdate",
    tool_input: { taskId: "1", status: "completed" },
  });
  storedLabels = json(labelsFile).t99;
  assert.deepEqual(JSON.parse(storedLabels["herdr.tasks"]), [
    { title: "Inspect config", status: "completed" },
  ]);
  runTaskHook("claude", "update", {
    session_id: claudeSession,
    tool_name: "TodoWrite",
    tool_input: { todos: [{ content: "Verify fix", status: "in_progress" }] },
  });
  storedLabels = json(labelsFile).t99;
  assert.deepEqual(JSON.parse(storedLabels["herdr.tasks"]), [
    { title: "Verify fix", status: "in_progress" },
  ]);

  const hookRegistryFile = path.join(hookHome, ".my-herdr-mod/agent-hooks.json");
  if (!windows) {
    const claudeSettingsPath = path.join(fakeClaudeHome, "settings.json");
    const claudeSettings = json(claudeSettingsPath);
    claudeSettings.permissions = { allow: ["Bash(bash '/old/herdr-tasks.sh':*)"] };
    claudeSettings.env = { KEEP_ME: "yes", CLAUDE_CODE_ENABLE_TODO_TOOLS: "1" };
    fs.writeFileSync(claudeSettingsPath, JSON.stringify(claudeSettings));

    const currentRegistry = json(hookRegistryFile);
    currentRegistry.claude.rules.allow = "Bash(bash '/old/herdr-tasks.sh':*)";
    delete currentRegistry.claude.rules.env;
    fs.writeFileSync(hookRegistryFile, JSON.stringify(currentRegistry));

    call("/bin/bash", [
      path.join(hookCheckout, "deploy.sh"),
      "--home",
      hookHome,
      "enable-hooks",
    ], { extraEnv: hookEnv });
    const upgradedClaude = json(claudeSettingsPath);
    assert.equal(upgradedClaude.permissions, undefined);
    assert.deepEqual(upgradedClaude.env, { KEEP_ME: "yes", CLAUDE_CODE_ENABLE_TODO_TOOLS: "1" });
  }

  if (windows) {
    call(host, [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "RemoteSigned",
      "-File",
      path.join(hookCheckout, "deploy.ps1"),
      "uninstall",
      "-HerdrHome",
      hookHome,
      "-Background",
    ], { extraEnv: hookEnv });
  } else {
    call("/bin/bash", [
      path.join(hookCheckout, "deploy.sh"),
      "--home",
      hookHome,
      "uninstall",
      "--background",
    ], { extraEnv: hookEnv });
  }
  const hookLayout = path.join(hookHome, "layouts/my-herdr-mod.json");
  for (let attempt = 0; attempt < 120; attempt++) {
    if (!fs.existsSync(hookLayout) && !fs.existsSync(hookRegistryFile)) break;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  assert.ok(!fs.existsSync(hookLayout));
  assert.ok(!fs.existsSync(hookRegistryFile));
  if (!windows) {
    const uninstalledClaude = json(path.join(fakeClaudeHome, "settings.json"));
    assert.equal(uninstalledClaude.permissions, undefined);
    assert.deepEqual(uninstalledClaude.env, { KEEP_ME: "yes" });
  }

  console.log("Bootstrap, layout selection, release and branch updates, consent, and uninstall passed.");
} finally {
  fs.rmSync(fixture, { recursive: true, force: true });
}
