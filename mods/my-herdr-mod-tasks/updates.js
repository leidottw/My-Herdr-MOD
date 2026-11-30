import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { appHome, exec, machines, readTextFile, window } from "herdr";

export const UPDATE_INTERVAL = 30 * 60 * 1000;
const DEFER_INTERVAL = 24 * 60 * 60 * 1000;
const JOB_TIMEOUT = 10 * 60 * 1000;
const REVISION = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function targetKey(machine) {
  return machine ?? "local";
}

function joinPath(base, ...parts) {
  const sep = base.includes("\\") ? "\\" : "/";
  return [base.replace(/[\\/]+$/, ""), ...parts].join(sep);
}

function lastOutputLine(text) {
  return (text ?? "").split(/\r?\n/).map(line => line.trim()).filter(Boolean).at(-1) ?? "";
}

function deployInvocation(target, operation, extras = []) {
  return target.platform === "windows"
    ? [
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File", joinPath(target.checkout, "deploy.ps1"), operation, "-HerdrHome", target.home, ...extras],
    ]
    : [
      "/bin/bash",
      [joinPath(target.checkout, "deploy.sh"), "--home", target.home, operation, ...extras],
    ];
}

function hookApps(hooks) {
  return hooks && typeof hooks === "object" && !Array.isArray(hooks) ? Object.keys(hooks).sort() : [];
}

function actionButton(theme, id, text, onClick, py = 4) {
  return div().id(id).px(8).py(py).rounded(5).bg(theme.chrome)
    .text_size(11.5).text_color(theme.foreground).cursor_pointer()
    .hover(el => el.bg(theme.hover)).on_click(onClick).child(text);
}

function updateYellow(theme) {
  return /^#[89a-f]/i.test(theme?.chrome ?? "") ? "#ca8a04" : "#facc15";
}

function highlightButton(theme, id, text, onClick, py = 3) {
  const yellow = updateYellow(theme);
  return div().id(id).px(8).py(py).rounded(5).bg(`${yellow}1f`)
    .border(1).border_color(`${yellow}66`)
    .text_size(11.5).font_medium().text_color(yellow).cursor_pointer()
    .hover(el => el.bg(`${yellow}33`)).on_click(onClick).child(text);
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

async function readInstallPlan(localSource) {
  if (!localSource?.checkout) return null;
  const git = (...args) => exec("git", ["-C", localSource.checkout, ...args], { timeout: 15000 });
  if (localSource.releaseRepo) {
    const head = await git("rev-parse", "HEAD");
    const revision = head.stdout?.trim() ?? "";
    if (head.code || !REVISION.test(revision)) return null;
    return {
      checkout: localSource.checkout,
      repository: localSource.releaseRepo,
      releaseRepo: localSource.releaseRepo,
      releaseRevision: revision,
    };
  }
  const origin = await git("config", "--local", "--get", "remote.origin.url");
  const repository = origin.code ? "" : origin.stdout.trim();
  if (!repository) return null;
  return { checkout: localSource.checkout, repository, releaseRepo: "", releaseRevision: "" };
}

function connectedMachines() {
  if (typeof machines !== "function") return [];
  const seen = new Set();
  const names = [];
  for (const item of machines() ?? []) {
    if (item?.name && item.layout === "ready" && !seen.has(item.name)) {
      seen.add(item.name);
      names.push(item.name);
    }
  }
  return names;
}

function localTarget() {
  return {
    key: "local",
    machine: null,
    home: appHome(),
    platform: window()?.platform === "windows" ? "windows" : "posix",
  };
}

async function probeRemoteTarget(machine) {
  try {
    const posix = await exec(
      "/bin/bash",
      ["-c", 'printf %s "${HERDR_APP_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}/herdr-app}"'],
      { on: machine, timeout: 10000 },
    );
    const home = posix.stdout?.trim();
    if (posix.code === 0 && home?.startsWith("/")) {
      return { key: machine, machine, home, platform: "posix" };
    }
  } catch {}
  try {
    const ps = await exec(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        '$t = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path (if ($env:XDG_CONFIG_HOME) { $env:XDG_CONFIG_HOME } else { Join-Path $HOME ".config" }) "herdr-app" }; [Console]::Out.WriteLine($t)',
      ],
      { on: machine, timeout: 10000 },
    );
    const home = ps.stdout?.trim();
    if (ps.code === 0 && /^(?:[a-z]:[\\/]|\\\\)/i.test(home ?? "")) {
      return { key: machine, machine, home, platform: "windows" };
    }
  } catch {}
  return null;
}

async function readUpdateFile(target, name) {
  const file = joinPath(target.home, ".my-herdr-mod", `${name}.json`);
  try {
    const text = await (target.machine ? readTextFile(file, { on: target.machine }) : readTextFile(file));
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

async function readSource(target) {
  const source = await readUpdateFile(target, "update-source");
  const checkout = source?.checkout;
  return typeof checkout === "string" && /^(?:\/|[a-z]:[\\/]|\\\\)/i.test(checkout) ? source : null;
}

function latestReleaseTag(slug, releaseCache) {
  if (releaseCache?.has(slug)) return releaseCache.get(slug);
  const request = (async () => {
    const curl = window()?.platform === "windows" ? "curl.exe" : "curl";
    const latest = await exec(curl, ["-fsS", "--max-time", "10", `https://api.github.com/repos/${slug}/releases/latest`], { timeout: 15000 });
    if (latest.code) return null;
    const tag = JSON.parse(latest.stdout)?.tag_name;
    return typeof tag === "string" && /^v[\w.-]+$/.test(tag) ? tag : null;
  })();
  releaseCache?.set(slug, request);
  return request;
}

async function publishedRevision(git, repository, releaseCache) {
  const slug = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\.git$/.exec(repository)?.[1];
  if (!slug) return null;
  const origin = await git("config", "--local", "--get", "remote.origin.url");
  if (origin.code || origin.stdout.trim() !== repository) return null;
  const tag = await latestReleaseTag(slug, releaseCache);
  if (!tag) return null;
  const ref = `refs/tags/${tag}`;
  const peeled = `${ref}^{}`;
  const refs = await git("ls-remote", "--exit-code", "origin", ref, peeled);
  if (refs.code) return null;
  const targets = new Map(refs.stdout.trim().split("\n").map(line => line.trim().split("\t").reverse()));
  return targets.get(peeled) ?? targets.get(ref);
}

async function trackedRevision(git) {
  const branch = await git("symbolic-ref", "--quiet", "HEAD");
  if (branch.code) return null;
  const tracking = await git("for-each-ref", "--format=%(upstream:remotename)%09%(upstream:remoteref)", branch.stdout.trim());
  const [remote, ref] = tracking.stdout.trim().split("\t");
  if (tracking.code || !remote || remote.startsWith("-") || !ref?.startsWith("refs/heads/")) return null;
  const latest = await git("ls-remote", "--exit-code", "--refs", remote, ref);
  const [revision, reportedRef] = latest.stdout.trim().split("\t");
  return latest.code || reportedRef !== ref ? null : revision;
}

export async function findUpdate({ checkout, releaseRepo }, target = null, releaseCache = null) {
  const execOptions = target?.machine ? { on: target.machine, timeout: 15000 } : { timeout: 15000 };
  const git = (...args) => exec("git", ["-C", checkout, ...args], execOptions);
  const [head, changes] = await Promise.all([
    git("rev-parse", "HEAD"), git("status", "--porcelain"),
  ]);
  if (head.code || changes.code || changes.stdout.trim()) return null;
  const revision = await (releaseRepo ? publishedRevision(git, releaseRepo, releaseCache) : trackedRevision(git));
  if (!REVISION.test(revision ?? "") || revision === head.stdout.trim()) return null;
  const ancestry = await git("merge-base", "--is-ancestor", head.stdout.trim(), revision);
  // A newly advertised object need not be in the local clone yet. The updater
  // fetches it and verifies the ancestry again before it changes the checkout.
  return ancestry.code === 1 ? null : { checkout, revision };
}

export class Updates {
  constructor() {
    this.offers = [];
    this.jobs = [];
    this.installs = [];
    this.installing = [];
    this.managedHooks = new Map();
    this.localCheckout = null;
    this.confirmingDesktopUninstall = false;
    this.uninstallingDesktop = false;
    this.desktopUninstallError = "";
    this.configOpen = false;
    this.seenMachines = new Set();
    this.remoteTargets = new Map();
    this.checking = false;
    this.polling = false;
  }

  get offer() {
    return this.offers[0] ?? null;
  }

  get job() {
    return this.jobs[0] ?? null;
  }

  get failed() {
    return this.offers.some(item => item.failed);
  }

  hasUpdate(activeMachine = null) {
    if (this.offers.length > 0 || this.jobs.length > 0) return true;
    const key = targetKey(activeMachine);
    return [...this.installs, ...this.installing].some(item => item.key === key && item.mode === "update");
  }

  toggleConfigMenu(cx, open = !this.configOpen) {
    this.configOpen = Boolean(open);
    if (!this.configOpen) {
      this.confirmingDesktopUninstall = false;
      for (const [key, entry] of this.managedHooks) {
        if (entry.confirming) this.managedHooks.set(key, { ...entry, confirming: false });
      }
    }
    cx.notify();
  }

  readDismissedInstalls() {
    try {
      const saved = JSON.parse(localStorage.getItem("dismissedRemoteInstall") ?? "[]");
      return new Set(Array.isArray(saved) ? saved.filter(item => typeof item === "string" && item) : []);
    } catch {
      return new Set();
    }
  }

  dismissedInstall(machine) {
    return this.readDismissedInstalls().has(machine);
  }

  readDeferred() {
    const now = Date.now();
    try {
      const saved = JSON.parse(localStorage.getItem("deferredUpdate") ?? "null");
      if (!saved || typeof saved !== "object") return {};
      const entries = saved.targets && typeof saved.targets === "object"
        ? saved.targets
        : typeof saved.revision === "string" && typeof saved.until === "number"
          ? { local: { revision: saved.revision, until: saved.until } }
          : {};
      const active = {};
      for (const [key, entry] of Object.entries(entries)) {
        if (typeof entry?.revision === "string" && typeof entry?.until === "number" && entry.until > now) {
          active[key] = { revision: entry.revision, until: entry.until };
        }
      }
      return active;
    } catch {
      return {};
    }
  }

  deferred(key, revision) {
    const entry = this.readDeferred()[key];
    return entry?.revision === revision && entry.until > Date.now();
  }

  async resolveTarget(machine) {
    if (!machine) return localTarget();
    if (this.remoteTargets.has(machine)) return this.remoteTargets.get(machine);
    const target = await probeRemoteTarget(machine);
    if (target) this.remoteTargets.set(machine, target);
    return target;
  }

  check(cx) {
    if (this.checking || window()?.visible === false) return;
    const connected = connectedMachines();
    const localUpdateBusy = this.jobs.length > 0 || this.offers.length > 0;
    const hookBusyKeys = new Set([...this.installing, ...this.installs].map(item => item.key));
    const candidates = [null, ...connected].filter(machine =>
      machine === null
        ? (!localUpdateBusy || !hookBusyKeys.has("local") || !this.managedHooks.has("local") || !this.localCheckout)
        : (!hookBusyKeys.has(machine) || !this.managedHooks.has(machine)));
    if (!candidates.length) {
      for (const name of connected) this.seenMachines.add(name);
      return;
    }
    this.checking = true;
    cx.spawn(async (next) => {
      try {
        const releaseCache = new Map();
        const foundJobs = new Map();
        const foundOffers = new Map();
        const foundInstalls = new Map();
        const foundManaged = new Map();
        const clearManaged = new Set();
        let localSourcePromise;
        const getLocalSource = () => (localSourcePromise ??= readSource(localTarget()));
        let installPlanPromise;
        const getInstallPlan = () => (installPlanPromise ??= getLocalSource().then(readInstallPlan));
        await Promise.all(candidates.map(async (machine) => {
          try {
            if (machine) this.seenMachines.add(machine);
            const target = await this.resolveTarget(machine);
            if (!target) return;
            const source = await (machine ? readSource(target) : getLocalSource());
            if (!machine) {
              if (!source) {
                this.localCheckout = null;
                clearManaged.add("local");
                return;
              }
              this.localCheckout = source.checkout;
              if (!localUpdateBusy) {
                const { checkout } = source;
                const result = await readUpdateFile(target, "update-status");
                let handledLocalUpdate = false;
                if (REVISION.test(result?.revision ?? "") && ["running", "failed"].includes(result.status)) {
                  const startedMs = 1000 * result.started;
                  if (result.status === "running" && Date.now() - startedMs < JOB_TIMEOUT) {
                    foundJobs.set(target.key, {
                      ...target,
                      checkout,
                      revision: result.revision,
                      since: Math.min(Date.now(), startedMs),
                      previousStarted: 0,
                      previousStatus: null,
                    });
                    handledLocalUpdate = true;
                  } else if (!this.deferred(target.key, result.revision)) {
                    foundOffers.set(target.key, {
                      ...target,
                      checkout,
                      revision: result.revision,
                      failed: true,
                      previousStarted: result.started ?? 0,
                    });
                    handledLocalUpdate = true;
                  }
                }
                if (!handledLocalUpdate) {
                  const update = await findUpdate(source, target, releaseCache);
                  if (update && !this.deferred(target.key, update.revision)) {
                    foundOffers.set(target.key, {
                      ...target,
                      checkout: update.checkout,
                      revision: update.revision,
                      failed: false,
                      previousStarted: result?.revision === update.revision ? (result.started ?? 0) : 0,
                    });
                  }
                }
              }
              if (!this.managedHooks.get("local")?.busy) {
                const apps = hookApps(await readUpdateFile(target, "agent-hooks"));
                if (apps.length) {
                  foundManaged.set("local", { ...target, checkout: source.checkout, apps, busy: false, confirming: false, error: "" });
                } else {
                  clearManaged.add("local");
                  if (!hookBusyKeys.has("local") && !this.dismissedInstall("local")) {
                    foundInstalls.set("local", { ...target, checkout: source.checkout, mode: "hooks", failed: false, error: "" });
                  }
                }
              }
              return;
            }
            if (!source) {
              clearManaged.add(target.key);
              const manifest = await readUpdateFile(target, "manifest");
              if (manifest && typeof manifest === "object" && Object.keys(manifest).length > 0) return;
              if (!hookBusyKeys.has(target.key) && !this.dismissedInstall(target.key) && await getInstallPlan()) {
                foundInstalls.set(target.key, { ...target, mode: "install", failed: false, error: "" });
              }
              return;
            }
            const { checkout } = source;
            const apps = hookApps(await readUpdateFile(target, "agent-hooks"));
            if (apps.length) {
              foundManaged.set(target.key, { ...target, checkout, apps, busy: false, confirming: false, error: "" });
            } else {
              clearManaged.add(target.key);
            }
            if (!hookBusyKeys.has(target.key)) {
              const update = await findUpdate(source, target, releaseCache);
              if (update) {
                if (!this.deferred(target.key, update.revision)) {
                  foundInstalls.set(target.key, {
                    ...target,
                    checkout: update.checkout,
                    revision: update.revision,
                    mode: "update",
                    failed: false,
                    error: "",
                  });
                }
                return;
              }
              if (!apps.length && !this.dismissedInstall(target.key)) {
                foundInstalls.set(target.key, { ...target, checkout, mode: "hooks", failed: false, error: "" });
              }
            }
          } catch {
            // A check can be retried later if Git, the remote machine, or the network is unavailable.
          }
        }));
        const order = new Map([null, ...connected].map((machine, index) => [targetKey(machine), index]));
        const merge = (existing, discovered) => {
          const byKey = new Map(existing.map(item => [item.key, item]));
          for (const [key, item] of discovered) {
            if (!byKey.has(key)) byKey.set(key, item);
          }
          return [...byKey.values()].sort((a, b) => (order.get(a.key) ?? Infinity) - (order.get(b.key) ?? Infinity));
        };
        this.jobs = merge(this.jobs, foundJobs);
        const jobKeys = new Set(this.jobs.map(job => job.key));
        this.offers = merge(this.offers, foundOffers).filter(offer => !jobKeys.has(offer.key));
        const installingKeys = new Set(this.installing.map(item => item.key));
        this.installs = merge(this.installs, foundInstalls).filter(item => !installingKeys.has(item.key));
        for (const key of clearManaged) {
          if (!this.managedHooks.get(key)?.busy) this.managedHooks.delete(key);
        }
        for (const [key, entry] of foundManaged) {
          const existing = this.managedHooks.get(key);
          if (existing?.busy || existing?.confirming) {
            this.managedHooks.set(key, { ...existing, apps: entry.apps, checkout: entry.checkout });
          } else {
            this.managedHooks.set(key, entry);
          }
        }
      } finally {
        this.checking = false;
        next.notify();
      }
    });
  }

  syncMachines(cx) {
    const ready = new Set(connectedMachines());
    let droppedManaged = false;
    for (const name of [...this.seenMachines]) {
      if (!ready.has(name)) {
        this.seenMachines.delete(name);
        this.remoteTargets.delete(name);
        if (this.managedHooks.delete(name)) droppedManaged = true;
      }
    }
    const keptInstalls = this.installs.filter(item => !item.machine || ready.has(item.machine));
    if (droppedManaged || keptInstalls.length !== this.installs.length) {
      this.installs = keptInstalls;
      cx.notify();
    }
    if ([...ready].some(name => !this.seenMachines.has(name))) {
      this.check(cx);
    }
  }

  dismissInstall(cx, machine = undefined) {
    const matches = item => machine === undefined || item.machine === machine;
    const targets = this.installs.filter(matches);
    if (!targets.length) return;
    let dismissed;
    let deferred;
    for (const item of targets) {
      if (item.mode === "update" && item.revision) {
        deferred ??= this.readDeferred();
        deferred[item.key] = { revision: item.revision, until: Date.now() + DEFER_INTERVAL };
      } else {
        dismissed ??= this.readDismissedInstalls();
        dismissed.add(item.key);
      }
    }
    if (deferred) localStorage.setItem("deferredUpdate", JSON.stringify({ targets: deferred }));
    if (dismissed) localStorage.setItem("dismissedRemoteInstall", JSON.stringify([...dismissed]));
    const targetSet = new Set(targets);
    this.installs = this.installs.filter(item => !targetSet.has(item));
    cx.notify();
  }

  installRemote(cx, machine = undefined) {
    const matches = item => machine === undefined || item.machine === machine;
    const pending = this.installs.filter(matches);
    if (!pending.length) return;
    if (pending.some(item =>
      this.installing.some(busy => busy.key === item.key) ||
      (!item.machine && this.jobs.some(job => job.key === item.key)))) return;
    const pendingSet = new Set(pending);
    this.installs = this.installs.filter(item => !pendingSet.has(item));
    this.installing = [...this.installing, ...pending];
    cx.notify();
    cx.spawn(async (next) => {
      const needsInstallPlan = pending.some(item => item.mode === "install");
      const plan = needsInstallPlan ? await readInstallPlan(await readSource(localTarget())) : null;
      if (needsInstallPlan && !plan) {
        this.installing = this.installing.filter(entry => !pendingSet.has(entry));
        this.installs = [
          ...this.installs,
          ...pending.map(item => ({ ...item, failed: true, error: "無法取得本機安裝來源" })),
        ];
        next.notify();
        return;
      }
      const quotePs = value => value.replaceAll("'", "''");
      await Promise.all(pending.map(async (item) => {
        try {
          let result;
          const options = item.machine ? { on: item.machine } : {};
          if (item.mode === "hooks") {
            const [command, args] = deployInvocation(item, "enable-hooks");
            result = await exec(command, args, { ...options, timeout: 60000 });
          } else if (item.mode === "update") {
            const [command, args] = deployInvocation(
              item,
              "update",
              [item.platform === "windows" ? "-Revision" : "--revision", item.revision],
            );
            result = await exec(command, args, { ...options, timeout: 120000 });
          } else if (item.platform === "windows") {
            const script = await readTextFile(joinPath(plan.checkout, "install.ps1"));
            if (!script) throw new Error("找不到 install.ps1");
            const bootstrap = [
              `$env:MY_HERDR_MOD_REPO = '${quotePs(plan.repository)}'`,
              `$env:MY_HERDR_MOD_RELEASE_REPO = '${quotePs(plan.releaseRepo)}'`,
              `$env:MY_HERDR_MOD_RELEASE_REVISION = '${quotePs(plan.releaseRevision)}'`,
              "$env:MY_HERDR_MOD_ENABLE_HOOKS = '1'",
              script,
            ].join("\n");
            result = await exec(
              "powershell.exe",
              ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-EncodedCommand", encodePowerShell(bootstrap)],
              { ...options, timeout: 120000 },
            );
          } else {
            const script = await readTextFile(joinPath(plan.checkout, "install.sh"));
            if (!script) throw new Error("找不到 install.sh");
            result = await exec(
              "/bin/bash",
              [
                "-c",
                'MY_HERDR_MOD_REPO=$1 MY_HERDR_MOD_RELEASE_REPO=$2 MY_HERDR_MOD_RELEASE_REVISION=$3 MY_HERDR_MOD_ENABLE_HOOKS=1 /bin/bash -c "$4" install.sh',
                "remote-install",
                plan.repository,
                plan.releaseRepo,
                plan.releaseRevision,
                script,
              ],
              { ...options, timeout: 120000 },
            );
          }
          if (result.code !== 0) {
            throw new Error(
              lastOutputLine(result.stderr) ||
              lastOutputLine(result.stdout) ||
              (item.mode === "update" ? `更新失敗 (exit ${result.code})` : `安裝失敗 (exit ${result.code})`),
            );
          }
          this.installing = this.installing.filter(entry => entry !== item);
          if (item.mode === "hooks" || item.mode === "install") {
            const source = item.checkout ? { checkout: item.checkout } : await readSource(item);
            const apps = hookApps(await readUpdateFile(item, "agent-hooks"));
            if (source?.checkout && apps.length) {
              this.managedHooks.set(item.key, {
                key: item.key,
                machine: item.machine,
                home: item.home,
                platform: item.platform,
                checkout: source.checkout,
                apps,
                busy: false,
                confirming: false,
                error: "",
              });
            }
          }
          if ((item.mode === "update" || item.mode === "install") && item.machine) {
            this.seenMachines.delete(item.machine);
          }
        } catch (err) {
          this.installing = this.installing.filter(entry => entry !== item);
          const message = err instanceof Error ? err.message : String(err);
          if (!this.installs.some(entry => entry.key === item.key)) {
            this.installs = [...this.installs, { ...item, failed: true, error: message }];
          }
        }
      }));
      next.notify();
    });
  }

  confirmUninstall(cx, machine = null, confirming = true) {
    const entry = this.managedHooks.get(targetKey(machine));
    if (!entry || entry.busy) return;
    this.managedHooks.set(entry.key, { ...entry, confirming: Boolean(confirming), error: "" });
    cx.notify();
  }

  uninstallHooks(cx, machine = null) {
    const key = targetKey(machine);
    const entry = this.managedHooks.get(key);
    if (!entry || entry.busy) return;
    if (this.installing.some(item => item.key === key) || (!entry.machine && this.jobs.length)) return;
    const running = { ...entry, busy: true, confirming: false, error: "" };
    this.managedHooks.set(key, running);
    cx.notify();
    cx.spawn(async (next) => {
      const operation = entry.machine ? "uninstall" : "disable-hooks";
      const [command, args] = deployInvocation(entry, operation);
      const options = entry.machine ? { on: entry.machine, timeout: 60000 } : { timeout: 60000 };
      try {
        const result = await exec(command, args, options);
        if (result.code !== 0) {
          throw new Error(
            lastOutputLine(result.stderr) ||
            lastOutputLine(result.stdout) ||
            (entry.machine ? `反安裝失敗 (exit ${result.code})` : `停用失敗 (exit ${result.code})`),
          );
        }
        this.managedHooks.delete(key);
        this.installs = this.installs.filter(item => item.key !== key);
        if (entry.machine) {
          this.seenMachines.delete(entry.machine);
        } else if (!this.dismissedInstall("local")) {
          this.installs = [
            {
              key: entry.key,
              machine: entry.machine,
              home: entry.home,
              platform: entry.platform,
              checkout: entry.checkout,
              mode: "hooks",
              failed: false,
              error: "",
            },
            ...this.installs,
          ];
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.managedHooks.set(key, { ...entry, busy: false, confirming: false, error: message });
      }
      next.notify();
    });
  }

  confirmDesktopUninstall(cx, confirming = true) {
    if (!this.localCheckout || this.uninstallingDesktop) return;
    this.confirmingDesktopUninstall = Boolean(confirming);
    this.desktopUninstallError = "";
    cx.notify();
  }

  uninstallDesktop(cx) {
    if (!this.localCheckout || this.uninstallingDesktop || this.jobs.length) return;
    this.uninstallingDesktop = true;
    this.confirmingDesktopUninstall = false;
    this.desktopUninstallError = "";
    cx.notify();
    cx.spawn(async (next) => {
      const target = { ...localTarget(), checkout: this.localCheckout };
      const [command, args] = deployInvocation(
        target,
        "uninstall",
        [target.platform === "windows" ? "-Background" : "--background"],
      );
      try {
        const result = await exec(command, args, { timeout: 15000 });
        if (result.code !== 0) {
          throw new Error(lastOutputLine(result.stderr) || lastOutputLine(result.stdout) || `解除安裝失敗 (exit ${result.code})`);
        }
      } catch (err) {
        this.uninstallingDesktop = false;
        this.desktopUninstallError = err instanceof Error ? err.message : String(err);
      }
      next.notify();
    });
  }

  later(cx) {
    if (!this.offers.length) return;
    const targets = this.readDeferred();
    const until = Date.now() + DEFER_INTERVAL;
    for (const offer of this.offers) {
      targets[offer.key] = { revision: offer.revision, until };
    }
    localStorage.setItem("deferredUpdate", JSON.stringify({ targets }));
    this.offers = [];
    cx.notify();
  }

  apply(cx) {
    if (!this.offers.length || this.jobs.length) return;
    const pending = this.offers;
    this.offers = [];
    const startedJobs = pending.map(offer => ({
      ...offer,
      since: Date.now(),
      previousStatus: offer.failed ? "failed" : null,
    }));
    this.jobs = startedJobs;
    cx.notify();
    cx.spawn(async (next) => {
      await Promise.all(startedJobs.map(async (job) => {
        const [command, args] = deployInvocation(
          job,
          "update",
          job.platform === "windows" ? ["-Background", "-Revision", job.revision] : ["--background", "--revision", job.revision],
        );
        try {
          const started = await exec(command, args, { timeout: 15000 });
          if (started.code !== 0) {
            throw new Error(lastOutputLine(started.stderr) || lastOutputLine(started.stdout) || `更新失敗 (exit ${started.code})`);
          }
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          if (this.jobs.includes(job)) {
            this.jobs = this.jobs.filter(item => item !== job);
            if (!this.offers.some(item => item.key === job.key)) {
              this.offers = [...this.offers, { ...job, failed: true, error }];
            }
          }
        }
      }));
      next.notify();
    });
  }

  progress(cx) {
    if (!this.jobs.length || this.polling) return;
    const active = [...this.jobs];
    this.polling = true;
    cx.spawn(async (next) => {
      try {
        await Promise.all(active.map(async (job) => {
          const result = await readUpdateFile(job, "update-status");
          const isCompleted = result?.status === "completed" && result.revision === job.revision &&
            (job.previousStatus === "failed"
              ? result.started >= job.previousStarted
              : result.started >= Math.floor(job.since / 1000) - 300);
          const isFailed = result?.status === "failed" && result.revision === job.revision &&
            (job.previousStatus === "failed"
              ? result.started > job.previousStarted
              : result.started >= Math.floor(job.since / 1000) - 300);
          const timedOut = Date.now() - job.since > JOB_TIMEOUT;
          if (isCompleted) {
            this.jobs = this.jobs.filter(item => item !== job);
            if (job.machine) this.seenMachines.delete(job.machine);
          } else if (isFailed || timedOut) {
            this.jobs = this.jobs.filter(item => item !== job);
            if (!this.offers.some(item => item.key === job.key)) {
              this.offers = [
                ...this.offers,
                {
                  ...job,
                  failed: true,
                  previousStarted: result?.revision === job.revision ? (result.started ?? job.previousStarted) : job.previousStarted,
                },
              ];
            }
          }
        }));
      } finally {
        this.polling = false;
        next.notify();
      }
    });
  }

  renderConfigButton(theme, activeMachine = null) {
    const hasUpdate = this.hasUpdate(activeMachine);
    const yellow = updateYellow(theme);
    const button = h_flex().id("tasks-config-button").items_center().gap(4).px(7).py(3).rounded(5)
      .cursor_pointer().text_size(11.5);
    if (hasUpdate) {
      button
        .bg(`${yellow}26`)
        .border(1)
        .border_color(`${yellow}88`)
        .text_color(yellow)
        .font_medium()
        .hover(el => el.bg(`${yellow}38`))
        .tooltip("有新版更新可供安裝")
        .child(svg("mods/workspace-chrome/settings.svg").size(12).flex_none().text_color(yellow))
        .child("Config");
    } else {
      const textColor = this.configOpen ? theme.foreground : theme.muted;
      button
        .bg(this.configOpen ? theme.selected : theme.chrome)
        .border(1)
        .border_color(this.configOpen ? theme.border : theme.chrome)
        .text_color(textColor)
        .hover(el => el.bg(theme.hover).text_color(theme.foreground))
        .tooltip("設定與更新")
        .child(svg("mods/workspace-chrome/settings.svg").size(12).flex_none().text_color(textColor))
        .child("Config");
    }
    return button.on_click((_event, cx) => this.toggleConfigMenu(cx));
  }

  renderInstallHint(theme, activeMachine = null) {
    const key = targetKey(activeMachine);
    const all = [
      ...this.installing.map(item => ({ ...item, busy: true })),
      ...this.installs.map(item => ({ ...item, busy: false })),
    ];
    const entries = all.filter(item => item.key === key && item.mode !== "update");
    if (!entries.length) return null;
    return v_flex().gap(8).children(entries.map((entry) => {
      const name = entry.machine ?? "本機";
      const isHooks = entry.mode === "hooks";
      const title = entry.busy
        ? isHooks ? `正在於 ${name} 啟用 Tasks hooks…` : `正在於 ${name} 安裝 Tasks hooks…`
        : entry.failed
          ? isHooks ? `${name} 啟用 hooks 失敗` : `${name} 安裝失敗`
          : isHooks ? `${name} 尚未啟用 Tasks hooks` : `${name} 尚未安裝 Tasks hooks`;
      const description = entry.failed
        ? entry.error || "安裝失敗"
        : isHooks
          ? `啟用 hooks 後，這個側欄就會自動同步 ${name} 上 Codex、Claude Code 與 agy 的任務進度。`
          : `安裝並啟用 hooks 後，這個側欄就會自動同步 ${name} 上 Codex、Claude Code 與 agy 的任務進度。`;
      const primaryLabel = entry.failed ? "重試" : isHooks ? "啟用 hooks" : "安裝並啟用 hooks";
      return v_flex()
        .id(`remote-install-${entry.key}`)
        .p(10)
        .gap(6)
        .rounded(8)
        .bg(theme.raised)
        .border(1)
        .border_color(theme.border)
        .child(div().text_size(12.5).font_medium().text_color(theme.foreground).child(title))
        .child(div().text_size(12).text_color(theme.muted).child(description))
        .when(!entry.busy, el => el
          .child(h_flex().gap(6).pt(2)
            .child(actionButton(
              theme,
              `install-remote-${entry.key}`,
              primaryLabel,
              (_event, cx) => this.installRemote(cx, entry.machine),
            ))
            .child(actionButton(
              theme,
              `dismiss-remote-install-${entry.key}`,
              "略過",
              (_event, cx) => this.dismissInstall(cx, entry.machine),
            ))));
    }));
  }

  renderConfigMenu(theme, activeMachine = null) {
    if (!this.configOpen) return null;
    const key = targetKey(activeMachine);
    const hookUpdate = [
      ...this.installing.map(item => ({ ...item, busy: true })),
      ...this.installs.map(item => ({ ...item, busy: false })),
    ].find(item => item.key === key && item.mode === "update") ?? null;
    const managed = this.managedHooks.get(key) ?? null;
    const hasDesktopUpdate = this.jobs.length > 0 || this.offers.length > 0;
    const desktopFailed = !this.jobs.length && this.failed;
    const desktopError = desktopFailed ? (this.offers.find(item => item.failed && item.error)?.error ?? "") : "";
    const desktopUpdateLabel = this.jobs.length
      ? "正在更新 My Herdr MOD…"
      : desktopFailed
        ? "更新失敗"
        : "My Herdr MOD 有新版";

    const menu = v_flex()
      .id("tasks-config-menu")
      .flex_none()
      .mx(10)
      .mt(8)
      .p(10)
      .gap(10)
      .rounded(8)
      .bg(theme.popover ?? theme.raised)
      .border(1)
      .border_color(theme.border);

    const updateSection = v_flex().gap(8);
    if (hasDesktopUpdate) {
      updateSection.child(v_flex().gap(6)
        .child(h_flex().items_center().justify_between().gap(8)
          .child(div().text_size(12).font_medium().text_color(theme.foreground).child(desktopUpdateLabel))
          .child(div().min_w(0).truncate().text_size(11).text_color(theme.muted).child("Desktop")))
        .when(Boolean(desktopError), el => el
          .child(div().text_size(11.5).text_color(theme.muted).child(desktopError)))
        .when(!this.jobs.length && this.offers.length > 0, el => el
          .child(h_flex().gap(6)
            .child(highlightButton(theme, "apply-update", desktopFailed ? "重試" : "更新", (_event, cx) => this.apply(cx)))
            .child(actionButton(theme, "defer-update", "稍後", (_event, cx) => this.later(cx), 3)))));
    }
    if (hookUpdate) {
      const name = hookUpdate.machine ?? "本機";
      const hookLabel = hookUpdate.busy
        ? `正在更新 ${name} 的 Tasks hooks…`
        : hookUpdate.failed
          ? `${name} 更新 hooks 失敗`
          : `${name} 的 Tasks hooks 有新版`;
      updateSection.child(v_flex().gap(6)
        .when(hasDesktopUpdate, el => el.pt(6).border_t(1).border_color(theme.border))
        .child(div().text_size(12).font_medium().text_color(theme.foreground).child(hookLabel))
        .when(Boolean(hookUpdate.failed && hookUpdate.error), el => el
          .child(div().text_size(11.5).text_color(theme.muted).child(hookUpdate.error)))
        .when(!hookUpdate.busy, el => el
          .child(h_flex().gap(6)
            .child(highlightButton(
              theme,
              `install-remote-${hookUpdate.key}`,
              hookUpdate.failed ? "重試" : "更新 hooks",
              (_event, cx) => this.installRemote(cx, hookUpdate.machine),
            ))
            .child(actionButton(
              theme,
              `dismiss-remote-install-${hookUpdate.key}`,
              "稍後",
              (_event, cx) => this.dismissInstall(cx, hookUpdate.machine),
              3,
            )))));
    }
    if (!hasDesktopUpdate && !hookUpdate) {
      updateSection.child(div().text_size(11.5).text_color(theme.muted).child("目前已是最新版本"));
    }
    menu.child(updateSection);

    if (managed) {
      const name = managed.machine ?? "本機";
      const appsText = managed.apps.length ? ` (${managed.apps.join(", ")})` : "";
      const statusLabel = managed.busy
        ? managed.machine ? `正在反安裝 ${name} hooks…` : "正在停用本機 hooks…"
        : `${name} · Hooks 已啟用${appsText}`;
      menu.child(v_flex()
        .pt(8)
        .border_t(1)
        .border_color(theme.border)
        .gap(6)
        .child(h_flex().items_center().justify_between().gap(8)
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(theme.muted).tooltip(statusLabel).child(statusLabel))
          .when(!managed.busy && !managed.confirming, el => el
            .child(actionButton(
              theme,
              `uninstall-hooks-${managed.key}`,
              managed.machine ? "反安裝 hooks" : "停用 hooks",
              (_event, cx) => this.confirmUninstall(cx, managed.machine, true),
              3,
            )))
          .when(!managed.busy && managed.confirming, el => el
            .child(h_flex().gap(6)
              .child(actionButton(
                theme,
                `confirm-uninstall-hooks-${managed.key}`,
                managed.machine ? "確定反安裝" : "確定停用",
                (_event, cx) => this.uninstallHooks(cx, managed.machine),
                3,
              ))
              .child(actionButton(
                theme,
                `cancel-uninstall-hooks-${managed.key}`,
                "取消",
                (_event, cx) => this.confirmUninstall(cx, managed.machine, false),
                3,
              )))))
        .when(Boolean(managed.error), el => el
          .child(div().text_size(11.5).text_color(theme.muted).child(managed.error))));
    }

    if (this.localCheckout) {
      const desktopLabel = this.uninstallingDesktop ? "正在解除安裝 Desktop MOD…" : "Desktop MOD";
      menu.child(v_flex()
        .pt(8)
        .border_t(1)
        .border_color(theme.border)
        .gap(6)
        .child(h_flex().items_center().justify_between().gap(8)
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(theme.muted).tooltip(desktopLabel).child(desktopLabel))
          .when(!this.uninstallingDesktop && !this.confirmingDesktopUninstall, el => el
            .child(actionButton(
              theme,
              "uninstall-desktop-mod",
              "解除安裝 MOD",
              (_event, cx) => this.confirmDesktopUninstall(cx, true),
              3,
            )))
          .when(!this.uninstallingDesktop && this.confirmingDesktopUninstall, el => el
            .child(h_flex().gap(6)
              .child(actionButton(
                theme,
                "confirm-uninstall-desktop-mod",
                "確定解除安裝",
                (_event, cx) => this.uninstallDesktop(cx),
                3,
              ))
              .child(actionButton(
                theme,
                "cancel-uninstall-desktop-mod",
                "取消",
                (_event, cx) => this.confirmDesktopUninstall(cx, false),
                3,
              )))))
        .when(Boolean(this.desktopUninstallError), el => el
          .child(div().text_size(11.5).text_color(theme.muted).child(this.desktopUninstallError))));
    }

    return menu;
  }
}
