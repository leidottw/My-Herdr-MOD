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

  const source = fs.readFileSync(path.join(repo, "mods/my-herdr-mod-tabs/updates.js"), "utf8")
    .replace(/\r\n/g, "\n").replace(/^import .*;\n/gm, "").replace(/^export /gm, "");
  const commands = [];
  const jobs = [];
  const values = new Map();
  const sandbox = {
    appHome: () => home,
    window: () => ({ platform: windows ? "windows" : "macos" }),
    localStorage: { getItem: (key) => values.get(key), setItem: (key, value) => values.set(key, value) },
    readTextFile: async (file) => {
      try { return fs.readFileSync(file, "utf8"); }
      catch (e) { console.error("DEBUG readTextFile failed:", file, e.message); throw e; }
    },
    exec: async (command, args) => {
      if (command === "/bin/bash" || command === "powershell.exe") {
        commands.push(args);
        return { code: 0 };
      }
      const result = call(command, args, { check: false });
      if (result.status !== 0 || result.error) {
        console.error("DEBUG exec non-zero:", command, args, "code:", result.status, "err:", result.error, "stderr:", result.stderr);
      }
      return { code: result.status, stdout: result.stdout, stderr: result.stderr };
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(source + "\nthis.Updates = Updates; this.findUpdate = findUpdate;", sandbox);
  const cx = { notify() {}, spawn(fn) { jobs.push(fn(cx)); } };
  const debugSource = JSON.parse(fs.readFileSync(path.join(state, "update-source.json"), "utf8"));
  console.error("DEBUG state update-source:", debugSource);
  const debugOffer = await sandbox.findUpdate(debugSource);
  console.error("DEBUG direct findUpdate:", debugOffer);
  const updates = new sandbox.Updates();
  updates.check(cx);
  await Promise.all(jobs.splice(0));
  console.error("DEBUG updates.offer:", updates.offer);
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
  sandbox.exec = async (command, args) => command.startsWith("curl")
    ? { code: 0, stdout: '{"tag_name":"v0.2.0"}' }
    : exec(command, args);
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
  console.log("Bootstrap, layout selection, release and branch updates, consent, and uninstall passed.");
} finally {
  fs.rmSync(fixture, { recursive: true, force: true });
}
