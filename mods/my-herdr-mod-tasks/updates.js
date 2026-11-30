import { div } from "gpui-kit";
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
      machine === null ? (!localUpdateBusy || !hookBusyKeys.has("local")) : !hookBusyKeys.has(machine));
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
              if (!source) return;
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
              if (!hookBusyKeys.has("local")) {
                const hooks = await readUpdateFile(target, "agent-hooks");
                if ((!hooks || typeof hooks !== "object" || !Object.keys(hooks).length) && !this.dismissedInstall("local")) {
                  foundInstalls.set("local", { ...target, checkout: source.checkout, mode: "hooks", failed: false, error: "" });
                }
              }
              return;
            }
            if (!source) {
              const manifest = await readUpdateFile(target, "manifest");
              if (manifest && typeof manifest === "object" && Object.keys(manifest).length > 0) return;
              if (!this.dismissedInstall(target.key) && await getInstallPlan()) {
                foundInstalls.set(target.key, { ...target, mode: "install", failed: false, error: "" });
              }
              return;
            }
            const { checkout } = source;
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
            const hooks = await readUpdateFile(target, "agent-hooks");
            if ((!hooks || typeof hooks !== "object" || !Object.keys(hooks).length) && !this.dismissedInstall(target.key)) {
              foundInstalls.set(target.key, { ...target, checkout, mode: "hooks", failed: false, error: "" });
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
      } finally {
        this.checking = false;
        next.notify();
      }
    });
  }

  syncMachines(cx) {
    const ready = new Set(connectedMachines());
    for (const name of [...this.seenMachines]) {
      if (!ready.has(name)) {
        this.seenMachines.delete(name);
        this.remoteTargets.delete(name);
      }
    }
    const keptInstalls = this.installs.filter(item => !item.machine || ready.has(item.machine));
    if (keptInstalls.length !== this.installs.length) {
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
            const [command, args] = item.platform === "windows"
              ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File", joinPath(item.checkout, "deploy.ps1"), "enable-hooks", "-HerdrHome", item.home]]
              : ["/bin/bash", [joinPath(item.checkout, "deploy.sh"), "--home", item.home, "enable-hooks"]];
            result = await exec(command, args, { ...options, timeout: 60000 });
          } else if (item.mode === "update") {
            const [command, args] = item.platform === "windows"
              ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File", joinPath(item.checkout, "deploy.ps1"), "update", "-HerdrHome", item.home, "-Revision", item.revision]]
              : ["/bin/bash", [joinPath(item.checkout, "deploy.sh"), "--home", item.home, "update", "--revision", item.revision]];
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
          if (item.mode === "update" && item.machine) this.seenMachines.delete(item.machine);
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
        const [command, ...args] = job.platform === "windows"
          ? ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File", joinPath(job.checkout, "deploy.ps1"), "update", "-HerdrHome", job.home, "-Background", "-Revision", job.revision]
          : ["/bin/bash", joinPath(job.checkout, "deploy.sh"), "--home", job.home, "update", "--background", "--revision", job.revision];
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

  renderUpgradeBanner(theme) {
    if (!this.jobs.length && !this.offers.length) return null;
    const failed = !this.jobs.length && this.failed;
    const label = this.jobs.length
      ? "正在更新 My Herdr MOD…"
      : failed
        ? "更新失敗"
        : "My Herdr MOD 有新版";
    const error = failed
      ? (this.offers.find(item => item.failed && item.error)?.error ?? "")
      : "";
    const button = (id, text, onClick) => div().id(id).px(8).py(3).rounded(5).bg(theme.chrome)
      .text_size(11.5).text_color(theme.foreground).cursor_pointer()
      .hover(el => el.bg(theme.hover)).on_click(onClick).child(text);
    return v_flex()
      .id("my-herdr-mod-update")
      .flex_none()
      .px(14)
      .py(9)
      .gap(6)
      .bg(theme.raised)
      .border_b(1)
      .border_color(theme.border)
      .child(h_flex().items_center().justify_between().gap(8)
        .child(div().text_size(12).font_medium().text_color(theme.foreground).child(label))
        .child(div().min_w(0).truncate().text_size(11).text_color(theme.muted).child("Desktop")))
      .when(Boolean(error), el => el
        .child(div().text_size(11.5).text_color(theme.muted).child(error)))
      .when(!this.jobs.length && this.offers.length > 0, el => el
        .child(h_flex().gap(6)
          .child(button("apply-update", failed ? "重試" : "更新", (_event, cx) => this.apply(cx)))
          .child(button("defer-update", "稍後", (_event, cx) => this.later(cx)))));
  }

  renderInstallHint(theme, activeMachine = null) {
    const key = targetKey(activeMachine);
    const all = [
      ...this.installing.map(item => ({ ...item, busy: true })),
      ...this.installs.map(item => ({ ...item, busy: false })),
    ];
    const entries = all.filter(item => item.key === key);
    if (!entries.length) return null;
    const button = (id, text, onClick) => div().id(id).px(8).py(4).rounded(5).bg(theme.chrome)
      .text_size(11.5).text_color(theme.foreground).cursor_pointer()
      .hover(el => el.bg(theme.hover)).on_click(onClick).child(text);
    return v_flex().gap(8).children(entries.map((entry) => {
      const name = entry.machine ?? "本機";
      const isUpdate = entry.mode === "update";
      const isHooks = entry.mode === "hooks";
      const title = entry.busy
        ? isUpdate ? `正在更新 ${name} 的 Tasks hooks…` : isHooks ? `正在於 ${name} 啟用 Tasks hooks…` : `正在於 ${name} 安裝 Tasks hooks…`
        : entry.failed
          ? isUpdate ? `${name} 更新 hooks 失敗` : isHooks ? `${name} 啟用 hooks 失敗` : `${name} 安裝失敗`
          : isUpdate ? `${name} 的 Tasks hooks 有新版` : isHooks ? `${name} 尚未啟用 Tasks hooks` : `${name} 尚未安裝 Tasks hooks`;
      const description = entry.failed
        ? entry.error || (isUpdate ? "更新失敗" : "安裝失敗")
        : isUpdate
          ? `更新後就會套用最新的 ${name} Tasks hooks 與同步腳本。`
          : isHooks
            ? `啟用 hooks 後，這個側欄就會自動同步 ${name} 上 Codex、Claude Code 與 agy 的任務進度。`
            : `安裝並啟用 hooks 後，這個側欄就會自動同步 ${name} 上 Codex、Claude Code 與 agy 的任務進度。`;
      const primaryLabel = entry.failed ? "重試" : isUpdate ? "更新 hooks" : isHooks ? "啟用 hooks" : "安裝並啟用 hooks";
      const secondaryLabel = isUpdate ? "稍後" : "略過";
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
            .child(button(
              `install-remote-${entry.key}`,
              primaryLabel,
              (_event, cx) => this.installRemote(cx, entry.machine),
            ))
            .child(button(
              `dismiss-remote-install-${entry.key}`,
              secondaryLabel,
              (_event, cx) => this.dismissInstall(cx, entry.machine),
            ))));
    }));
  }
}
