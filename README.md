# My Herdr MOD

My Herdr MOD 為 Herdr Desktop 提供 `my-herdr-mod` 版面。這套版面包含顯示 HC 終端 ID 的 Agents 清單、有 Tasks 按鈕的分頁列，以及 Codex、Claude Code 和 `agy` 的 Tasks 面板。

## 安裝

在使用 Herdr Desktop 的電腦上，先開過 Herdr 一次，讓它建立內建版面和 mods。一行安裝需要 Git，macOS 和 Ubuntu 也需要 Bash 與 `jq`。下列指令在第一個公開 GitHub Release 發布後即可使用。 [Herdr Desktop 官方安裝說明](https://github.com/herdrdev/herdr-app#install)

```sh
curl -fsSL https://github.com/leidottw/My-Herdr-MOD/releases/latest/download/install.sh | bash
```

Windows 使用內建的 Windows PowerShell 5.1 或 PowerShell 7。

```powershell
irm https://github.com/leidottw/My-Herdr-MOD/releases/latest/download/install.ps1 | iex
```

安裝腳本會在使用者資料目錄建立 Git checkout，供之後更新使用。如果你已經 clone 或解壓縮專案，也可以在專案目錄執行下列指令。

| 操作 | macOS／Ubuntu | Windows PowerShell |
| --- | --- | --- |
| 安裝或重新插上 | `bash deploy.sh install` | `.\deploy.ps1 install` |
| 更新 Git 並部署 | `bash deploy.sh update` | `.\deploy.ps1 update` |
| 套用目前 checkout | `bash deploy.sh sync` | `.\deploy.ps1 sync` |
| 查看狀態 | `bash deploy.sh status` | `.\deploy.ps1 status` |
| 拔除 | `bash deploy.sh uninstall` | `.\deploy.ps1 uninstall` |

Windows 若本機執行原則阻擋由 Git 取得的腳本，可以在新程序使用 `powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\deploy.ps1 install`。

在 macOS 或 Ubuntu 可以先以 `jq --version` 確認環境。需要安裝時，macOS 可使用 `brew install jq`，Ubuntu 可使用 `sudo apt install jq`。

`install` 完成後會切到 `my-herdr-mod`。Herdr 關著時，安裝器會記住這個選擇，下次開啟時套用。在只裝 Herdr Core 的主機上，安裝器會部署檔案。暫時停用時可用 `Ctrl+Shift+L` 選另一個版面。若卸載時正使用本專案的版面，安裝器會先切回 `main`。 [Herdr 官方版面與 mod 指南](https://github.com/herdrdev/herdr-app/blob/master/defaults/AGENTS.md)

使用 `my-herdr-mod` 版面時，Herdr 會在載入版面、遠端主機連線就緒以及每 30 分鐘檢查版本，範圍包含執行 Herdr Desktop 的本機與已連線的遠端 `herdr-core` 主機。一行安裝會檢查 GitHub 最新正式 Release，從 Git checkout 安裝則會檢查該 checkout 追蹤的分支。當本機 Desktop MOD 或目前 focus 的遠端 `herdr-core` 有新版時，**Tasks 側欄標題列最右側的 `Config` 按鈕**會變成醒目的黃色，點開下拉選單即可執行對應的「更新」／「更新 hooks」（按鈕文字同樣以黃色標示）或「稍後」（暫停提示該版本 24 小時）；若已連線的遠端 `herdr-core` 主機尚未安裝本專案或尚未啟用 hooks，**Tasks 側欄內**會顯示安裝／啟用提示卡片與按鈕，按「安裝並啟用 hooks」或「啟用 hooks」即可由 Desktop 直接於遠端完成設定。

手動更新時，一行安裝的使用者可以重新執行最新 Release 的安裝指令。自行 clone 的使用者可以執行 `update`，安裝器會執行 `git pull --ff-only` 再套用檔案。若直接解壓縮安裝，更新時下載新封存檔並執行 `sync`。

## 設定與資料

部署範圍是 `layouts/my-herdr-mod.json` 和 `mods/my-herdr-mod-{agents,tabs,tasks}/`，可以與各台電腦的既有版面和設定並存。安裝器在 `.my-herdr-mod/` 記錄所管理的檔案。遇到同名檔案或部署後手動修改的檔案會停止並列出路徑。可以先把想保留的修改複製到 checkout，再處理部署位置的差異。

預設從 `HERDR_APP_HOME`、`XDG_CONFIG_HOME/herdr-app`、使用者家目錄的 `.config/herdr-app` 依序選擇設定位置。若有多套 Herdr 設定，可以執行 `bash deploy.sh --home ~/test-herdr install` 或 `.\deploy.ps1 install -HerdrHome ~/test-herdr` 指定目標。 [Herdr 官方設定路徑說明](https://github.com/herdrdev/herdr-app/blob/master/docs/security.md)

Tasks 可以顯示 agent 透過 hook 維護的 `herdr.tasks` 標籤，或直接讀取 agent 所在電腦上的 Codex 或 Claude Code session。讀取工具在 Windows 使用 PowerShell，在 macOS 和 Ubuntu 使用 Bash 與 `jq`。Windows 的自動配對可使用 session ID，Claude Code 也可透過終端所回報 PID 的 session 記錄配對。啟用 hook 後，工作階段一開始就會先把 `herdr.tasks` 初始化為 `[]`，讓 Tasks 側欄能區分「Hook 已連線同步中」與「尚未配對」狀態。

## 自動同步 Tasks

安裝或同步後，在執行 agent 的電腦上啟用 hook。Windows 執行 `.\deploy.ps1 enable-hooks`。macOS 或 Ubuntu 執行 `bash deploy.sh enable-hooks`。安裝器會為 PATH 中的 Codex、Claude Code 和 Antigravity CLI（`agy`）加入 hook，保留各工具原有的設定。重新開啟或恢復 agent 工作階段後，hook 會在有 `HC_TERMINAL_ID` 的終端生效。Codex 首次需透過 `/hooks` 信任新增的兩個 hook。

如果 agent 都跑在只裝 `herdr-core` 的遠端主機（例如 Ubuntu），只要在連上 Herdr Desktop 時點選 **Tasks 側欄內** 顯示的「安裝並啟用 hooks」（或「啟用 hooks」）即可一次完成遠端部署與啟用 hooks；若想從命令列一次完成安裝與啟用 hooks，也可在安裝時加上 `MY_HERDR_MOD_ENABLE_HOOKS=1`（或對 `install.sh` 傳入 `--enable-hooks`，或依序執行 `bash deploy.sh install` 與 `bash deploy.sh enable-hooks`）。遠端主機上的 `hc` 負責終端標籤，Windows 和 Mac 各自安裝版面後即可顯示同一份資料；之後版本更新也會由 **Tasks 側欄右上角 `Config` 按鈕** 變黃提示，並在下拉選單內觸發更新。

從舊版升級時先用 `git pull --ff-only` 取得新版，再用對應平台的 `sync`。`sync` 會遷移版面檔、mod 目錄和已登錄的 hooks。若原本正在用舊版面，會自動切到 `my-herdr-mod`。遷移後 Codex 會要求重新信任新定義。

任務維護的指示會放進啟動時的背景上下文，Tasks 面板關閉時也能同步。Codex、Claude Code 和 `agy` 皆使用各自的內建任務工具（`update_plan`、`TaskCreate`／`TaskUpdate`／`TodoWrite`、`update_steps`），不需要外部腳本白名單；啟用 hooks 時會在 Claude Code 的 `settings.json` 加入 `env.CLAUDE_CODE_ENABLE_TODO_TOOLS = "1"`，確保較新模型仍開啟內建任務工具，停用或卸載時一併還原。`agy` 另相容於當次會話 artifacts 目錄的 `herdr-tasks.json`。hook 會把清單寫到與會話對應的 Herdr 終端標籤。 [Codex Hooks](https://learn.chatgpt.com/docs/hooks) · [Claude Code Hooks](https://code.claude.com/docs/en/hooks) · [Antigravity CLI Hooks](https://antigravity.google/docs/hooks?tab=cli)

`disable-hooks` 可停用這個專案加入的 hook。`uninstall` 也會移除這些 hook。更新 mod 後，已啟用的 hook 會使用部署中的新版腳本。在 Herdr Desktop 的 **Tasks 側欄標題列最右側 `Config` 下拉選單**也提供附帶二次確認的操作按鈕：目前 focus 的遠端 `herdr-core` 主機已啟用 hooks 時會顯示 **「反安裝 hooks」**（完整移除遠端部署與 hooks），本機已啟用 hooks 時會顯示 **「停用 hooks」**（僅停用本機 hooks、保留 Desktop 版面），並另有 **「解除安裝 MOD」** 可直接將 Herdr Desktop 切回預設 `main` 版面並完整移除本機部署與 hooks。

## 在多台電腦共用

從同一個 GitHub Release 安裝各台電腦的 Herdr Desktop，或從同一個 Git repo clone。若要發行自己的 fork，把 `main` 推到 fork 並依下節發布。第一次設定遠端時，可用 fork 的 clone URL 設定 `origin`。

```sh
git remote add origin "GIT_REPO_URL"
git push -u origin main
```

其他電腦可用一行安裝，或用 `git clone "GIT_REPO_URL"` 取得同一個 repo，再依上面的指令安裝。

## 發布到 GitHub

GitHub Actions 會在 Ubuntu、macOS 和 Windows 驗證安裝、版面切換和更新。推送 `v*` 標籤後，三個平台的測試通過才會發布 GitHub Release。 [CI 設定](.github/workflows/ci.yml)

```sh
git tag v0.1.0
git push origin v0.1.0
```

Release 包含 `install.sh`、`install.ps1`、`my-herdr-mod.tar.gz`、`my-herdr-mod.zip` 和 `SHA256SUMS.txt`。CI 會把發布用的 GitHub repo 網址和該次發布的 Git 提交填進兩個安裝腳本。同一組封存檔可供各平台使用，適合下載後手動部署。
