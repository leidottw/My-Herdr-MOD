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
  const remoteHomes = new Map();
  let machineList = [{ name: null, layout: "ready" }];
  const jobs = [];
  const values = new Map();
  const makeEl = () => {
    const el = new Proxy({}, {
      get(_target, prop) {
        if (prop === "when") return (cond, fn) => { if (cond) fn(el); return el; };
        return () => el;
      },
    });
    return el;
  };
  const sandbox = {
    div: makeEl,
    h_flex: makeEl,
    v_flex: makeEl,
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
  assert.equal(commands.length, 0);
  updates.later(cx);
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
  assert.deepEqual(Array.from(updates.installs, item => item.machine), ["uninstalled-box"]);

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
  assert.equal(updates.offer?.machine, "remote-box");
  assert.equal(updates.offer?.revision, latest);
  assert.equal(updates.renderUpgradeBanner({}, null), null);
  assert.equal(updates.renderUpgradeBanner({}, "uninstalled-box"), null);
  assert.ok(updates.renderUpgradeBanner({}, "remote-box"));
  assert.equal(updates.renderInstallHint({}, null), null);
  assert.equal(updates.renderInstallHint({}, "remote-box"), null);
  assert.ok(updates.renderInstallHint({}, "uninstalled-box"));

  updates.later(cx, null);
  assert.equal(updates.offer?.machine, "remote-box");
  updates.later(cx, "remote-box");
  assert.equal(updates.offer, null);
  updates.check(cx);
  await Promise.all(jobs.splice(0));
  assert.equal(updates.offer, null);

  values.clear();
  updates.check(cx);
  await Promise.all(jobs.splice(0));
  assert.equal(updates.offer?.machine, "remote-box");
  assert.equal(updates.offer?.revision, latest);

  const normalExec = sandbox.exec;
  sandbox.exec = async (command, args, options) => {
    const reply = await normalExec(command, args, options);
    if ((command === "/bin/bash" || command === "powershell.exe") && options?.on === "remote-box" && args.includes("update")) {
      return { code: 1, stdout: "", stderr: "fatal: mock update failure\n" };
    }
    return reply;
  };
  updates.apply(cx, "remote-box");
  await Promise.all(jobs.splice(0));
  sandbox.exec = normalExec;
  assert.equal(deployCalls.length, 1);
  assert.equal(deployCalls[0].on, "remote-box");
  assert.equal(deployCalls[0].timeout, 120000);
  assert.ok(!deployCalls[0].args.includes("--background") && !deployCalls[0].args.includes("-Background"));
  assert.equal(updates.job, null);
  assert.equal(updates.failed, true);
  assert.equal(updates.offer?.error, "fatal: mock update failure");

  updates.apply(cx, "remote-box");
  await Promise.all(jobs.splice(0));
  assert.equal(deployCalls.length, 2);
  assert.equal(deployCalls[1].on, "remote-box");
  assert.equal(deployCalls[1].timeout, 120000);
  assert.ok(!deployCalls[1].args.includes("--background") && !deployCalls[1].args.includes("-Background"));
  assert.equal(deployCalls[1].args.at(-1), latest);
  assert.equal(updates.job, null);
  assert.equal(updates.offer, null);

  call("git", ["-C", remoteCheckout, "reset", "--quiet", "--hard", latest]);
  updates.syncMachines(cx);
  await Promise.all(jobs.splice(0));
  assert.deepEqual(Array.from(updates.installs, item => [item.machine, item.mode]), [
    ["remote-box", "hooks"],
    ["uninstalled-box", "install"],
  ]);

  updates.installRemote(cx, "remote-box");
  await Promise.all(jobs.splice(0));
  assert.equal(remoteInstallCalls.length, 1);
  assert.equal(remoteInstallCalls[0].on, "remote-box");
  assert.ok(remoteInstallCalls[0].args.includes("enable-hooks"));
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
  assert.equal(remoteInstallCalls.length, 2);
  assert.equal(remoteInstallCalls[1].on, "uninstalled-box");
  assert.equal(updates.installing.length, 0);
  assert.equal(updates.installs.length, 0);
  if (process.platform === "win32") {
    assert.equal(remoteInstallCalls[1].command, "powershell.exe");
    const decoded = Buffer.from(remoteInstallCalls[1].args.at(-1), "base64").toString("utf16le");
    assert.match(decoded, new RegExp(repositoryUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.ok(decoded.includes(approved));
    assert.ok(decoded.includes("MY_HERDR_MOD_ENABLE_HOOKS = '1'"));
  } else {
    assert.equal(remoteInstallCalls[1].command, "/bin/bash");
    assert.equal(remoteInstallCalls[1].args[2], "remote-install");
    assert.equal(remoteInstallCalls[1].args[3], repositoryUrl);
    assert.equal(remoteInstallCalls[1].args[4], repositoryUrl);
    assert.equal(remoteInstallCalls[1].args[5], approved);
    assert.ok(remoteInstallCalls[1].args[6].includes("MY_HERDR_MOD_ENABLE_HOOKS"));
  }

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
  } else {
    const fakeLocalBin = path.join(hookRoot, ".local/bin");
    const fakeNvmBin = path.join(hookRoot, ".nvm/versions/node/v24.0.0/bin");
    fs.mkdirSync(fakeLocalBin, { recursive: true });
    fs.mkdirSync(fakeNvmBin, { recursive: true });
    fs.writeFileSync(path.join(fakeLocalBin, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    fs.writeFileSync(path.join(fakeNvmBin, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const toolDir = cmd => path.dirname(call("/bin/sh", ["-c", `command -v ${cmd}`]).stdout.trim());
    hookEnv.PATH = [...new Set([bin, "/usr/bin", "/bin", toolDir("git"), toolDir("jq")])].join(path.delimiter);
    if (windows) fs.writeFileSync(path.join(bin, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  if (windows) {
    call(host, ["-NoProfile", "-NonInteractive", "-Command", "Invoke-Expression ([IO.File]::ReadAllText($env:MY_HERDR_TEST_INSTALLER))"],
      { extraEnv: { ...hookEnv, MY_HERDR_TEST_INSTALLER: path.join(repo, "install.ps1") } });
  } else {
    call("/bin/bash", [], { input: fs.readFileSync(path.join(repo, "install.sh")), extraEnv: hookEnv });
  }
  const hookRegistry = json(path.join(hookHome, ".my-herdr-mod/agent-hooks.json"));
  assert.ok(hookRegistry.codex);
  const codexHookCommand = json(path.join(fakeCodexHome, "hooks.json")).hooks.SessionStart[0].hooks[0].command;
  if (windows) {
    assert.match(Buffer.from(codexHookCommand.split(" ").at(-1), "base64").toString("utf16le"), /sync-tasks/);
  } else {
    assert.ok(hookRegistry.claude);
    assert.match(codexHookCommand, /sync-tasks/);
    assert.match(JSON.stringify(json(path.join(fakeClaudeHome, "settings.json")).hooks), /sync-tasks/);
  }

  console.log("Bootstrap, layout selection, release and branch updates, consent, and uninstall passed.");
} finally {
  fs.rmSync(fixture, { recursive: true, force: true });
}
