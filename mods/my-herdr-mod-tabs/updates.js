import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { appHome, exec, readTextFile, window } from "herdr";

export const UPDATE_INTERVAL = 30 * 60 * 1000;
const DEFER_INTERVAL = 24 * 60 * 60 * 1000;
const JOB_TIMEOUT = 10 * 60 * 1000;
const REVISION = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

async function readUpdateFile(name) {
  try { return JSON.parse(await readTextFile(`${appHome()}/.my-herdr-mod/${name}.json`)); }
  catch { return null; }
}

async function readSource() {
  const source = await readUpdateFile("update-source");
  const checkout = source?.checkout;
  return typeof checkout === "string" && /^(?:\/|[a-z]:[\\/]|\\\\)/i.test(checkout) ? source : null;
}

async function publishedRevision(git, repository) {
  const slug = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\.git$/.exec(repository)?.[1];
  if (!slug) return null;
  const origin = await git("config", "--local", "--get", "remote.origin.url");
  if (origin.code || origin.stdout.trim() !== repository) return null;
  const curl = window()?.platform === "windows" ? "curl.exe" : "curl";
  const latest = await exec(curl, ["-fsS", "--max-time", "10", `https://api.github.com/repos/${slug}/releases/latest`], { timeout: 15000 });
  if (latest.code) return null;
  const tag = JSON.parse(latest.stdout)?.tag_name;
  if (typeof tag !== "string" || !/^v[\w.-]+$/.test(tag)) return null;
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

export async function findUpdate({ checkout, releaseRepo }) {
  const git = (...args) => exec("git", ["-C", checkout, ...args], { timeout: 15000 });
  const [head, changes] = await Promise.all([
    git("rev-parse", "HEAD"), git("status", "--porcelain"),
  ]);
  if (head.code || changes.code || changes.stdout.trim()) return null;
  const revision = await (releaseRepo ? publishedRevision(git, releaseRepo) : trackedRevision(git));
  if (!REVISION.test(revision ?? "") || revision === head.stdout.trim()) return null;
  const ancestry = await git("merge-base", "--is-ancestor", head.stdout.trim(), revision);
  // A newly advertised object need not be in the local clone yet. The updater
  // fetches it and verifies the ancestry again before it changes the checkout.
  return ancestry.code === 1 ? null : { checkout, revision };
}

export class Updates {
  deferred(revision) {
    try {
      const saved = JSON.parse(localStorage.getItem("deferredUpdate") ?? "null");
      return saved?.revision === revision && saved.until > Date.now();
    } catch { return false; }
  }

  check(cx) {
    if (this.checking || this.job || this.offer || window()?.visible === false) return;
    this.checking = true;
    cx.spawn(async (next) => {
      try {
        const source = await readSource();
        if (!source) return;
        const { checkout } = source;
        const result = await readUpdateFile("update-status");
        if (REVISION.test(result?.revision ?? "") && ["running", "failed"].includes(result.status)) {
          const operation = { checkout, revision: result.revision, since: 1000 * result.started };
          if (result.status === "running" && Date.now() - operation.since < JOB_TIMEOUT) {
            this.job = operation;
            return;
          }
          if (!this.deferred(operation.revision)) {
            this.offer = operation;
            this.failed = true;
            return;
          }
        }
        const update = await findUpdate(source);
        if (update && !this.deferred(update.revision)) this.offer = update;
      } catch {
        // A check can be retried later if Git or the network is unavailable.
      } finally {
        this.checking = false;
        next.notify();
      }
    });
  }

  later(cx) {
    if (!this.offer) return;
    localStorage.setItem("deferredUpdate", JSON.stringify({ revision: this.offer.revision, until: Date.now() + DEFER_INTERVAL }));
    this.offer = null;
    this.failed = false;
    cx.notify();
  }

  apply(cx) {
    if (!this.offer || this.job) return;
    const { checkout, revision } = this.offer;
    const target = appHome();
    const [command, ...args] = window()?.platform === "windows"
      ? ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File", `${checkout}/deploy.ps1`, "update", "-HerdrHome", target, "-Background", "-Revision", revision]
      : ["/bin/bash", `${checkout}/deploy.sh`, "--home", target, "update", "--background", "--revision", revision];
    const job = { checkout, revision, since: Date.now() };
    this.job = job;
    this.offer = null;
    this.failed = false;
    cx.notify();
    cx.spawn(async (next) => {
      try {
        const started = await exec(command, args, { timeout: 15000 });
        if (started.code !== 0) throw new Error("Could not start update");
      } catch {
        if (this.job === job) {
          this.offer = job;
          this.job = null;
          this.failed = true;
          next.notify();
        }
      }
    });
  }

  progress(cx) {
    if (!this.job || this.polling) return;
    const job = this.job;
    this.polling = true;
    cx.spawn(async (next) => {
      try {
        const result = await readUpdateFile("update-status");
        const current = result?.revision === job.revision && result.started >= Math.floor(job.since / 1000);
        if (current && result.status === "completed") this.job = null;
        else if ((current && result.status === "failed") || Date.now() - job.since > JOB_TIMEOUT) {
          this.offer = job;
          this.job = null;
          this.failed = true;
        }
      } finally {
        this.polling = false;
        next.notify();
      }
    });
  }

  render(theme) {
    if (!this.offer && !this.job) return null;
    const button = (id, label, onClick) => div().id(id).px(6).py(3).rounded(5).cursor_pointer()
      .hover(el => el.bg(theme.hover)).on_click(onClick).child(label);
    return h_flex().id("my-herdr-mod-update").flex_none().items_center().gap(4).px(6).text_size(11).text_color(theme.foreground)
      .child(div().child(this.job ? "正在更新 My Herdr MOD…" : this.failed ? "更新失敗" : "My Herdr MOD 有新版"))
      .when(Boolean(this.offer), el => el
        .child(button("apply-update", this.failed ? "重試" : "更新", (_event, cx) => this.apply(cx)))
        .child(button("defer-update", "稍後", (_event, cx) => this.later(cx))));
  }
}
