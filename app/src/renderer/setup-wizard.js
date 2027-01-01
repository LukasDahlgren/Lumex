// First-run setup assistant. Self-contained: it talks to the main process through the
// setup* bridge methods and asks app.js to sync or open Add → Keep Local through a
// "lumex:setup-action" window event.
(() => {
  "use strict";
  const bridge = window.lumex;
  const dialog = document.getElementById("setupDialog");
  if (!dialog || typeof bridge?.getSetupState !== "function") return;

  const DOCS_URL = "https://github.com/LukasDahlgren/Lumex/blob/main/docs/setup/rclone-setup.md";
  const RCLONE_INSTALL_URL = "https://rclone.org/install/";
  const TMDB_KEY_URL = "https://www.themoviedb.org/settings/api";
  const STEPS = ["welcome", "rclone", "remote", "test", "tmdb", "done"];
  const STEP_TITLES = {
    welcome: "Welcome to Lumex",
    rclone: "Find rclone",
    remote: "Encrypted cloud remote",
    test: "Test the connection",
    tmdb: "Movie details (optional)",
    done: "You're set up",
  };

  const body = document.getElementById("setupBody");
  const foot = document.getElementById("setupFoot");
  const heading = document.getElementById("setupHeading");
  const stepLabel = document.getElementById("setupStepLabel");
  const progress = document.getElementById("setupProgress");

  const ICONS = {
    ok: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/></svg>`,
    warn: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4M12 17h.01"/></svg>`,
    error: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m15 9-6 6M9 9l6 6"/></svg>`,
    local: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>`,
    cloud: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 18a5 5 0 1 1 .8-9.94A7 7 0 0 1 21 11a3.5 3.5 0 0 1-1.5 7Z"/><rect x="10" y="12" width="5" height="4" rx="1"/><path d="M11 12v-1.2a1.5 1.5 0 0 1 3 0V12"/></svg>`,
    sync: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 0 1-15.5 6.2L3 16M3 12a9 9 0 0 1 15.5-6.2L21 8"/><path d="M21 3v5h-5M3 21v-5h5"/></svg>`,
    folder: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/></svg>`,
  };

  let state = { remoteName: "movies-crypt", platform: "darwin" };
  let step = "welcome";
  /** What the user chose to start with. Local files skip the cloud steps. */
  let local = false;
  // Bumped on every render so a slow rclone call can't paint over a step the user left.
  let renderToken = 0;

  const { escapeHtml } = window.LumexFormat;
  const remote = () => `${state.remoteName}:`;
  const isWin = () => state.platform === "win32";

  function status(tone, title, detail = "") {
    const icon = tone === "busy" ? `<span class="setup-spinner"></span>` : ICONS[tone] || "";
    return `<div class="setup-status" data-tone="${tone}" role="status">
      <span class="setup-status-icon">${icon}</span>
      <span class="setup-status-text"><strong>${title}</strong>${detail ? `<span>${detail}</span>` : ""}</span>
    </div>`;
  }

  function commands(list) {
    if (!list?.length) return "";
    return `<div class="setup-commands">${list.map((cmd) => `
      <div class="setup-command"><code>${escapeHtml(cmd)}</code>
        <button class="btn" type="button" data-copy="${escapeHtml(cmd)}" aria-label="Copy ${escapeHtml(cmd)}">Copy</button>
      </div>`).join("")}</div>`;
  }

  function choice(action, icon, title, text) {
    return `<button class="setup-choice" type="button" data-setup="${action}">
      <span class="setup-choice-icon">${ICONS[icon]}</span>
      <strong>${title}</strong><span>${text}</span>
    </button>`;
  }

  const btn = (action, label, { primary = false, back = false, disabled = false } = {}) =>
    `<button class="btn${primary ? " btn-primary" : ""}${back ? " setup-back" : ""}" type="button" data-setup="${action}"${disabled ? " disabled" : ""}>${label}</button>`;

  const docsLink = (label = "Read the cloud storage setup guide") =>
    `<a href="${DOCS_URL}" target="_blank" rel="noopener noreferrer">${label}</a>`;

  function setChrome() {
    const index = STEPS.indexOf(step);
    heading.textContent = STEP_TITLES[step];
    const numbered = step !== "welcome" && !local;
    stepLabel.textContent = !numbered ? "" : `Step ${index + 1} of ${STEPS.length}`;
    progress.hidden = !numbered;
    [...progress.children].forEach((li, i) => li.classList.toggle("is-done", i <= index));
    document.getElementById("setupSkipBtn").textContent = step === "done" ? "Close" : "Skip setup";
  }

  function paint(bodyHtml, footHtml) {
    setChrome();
    body.innerHTML = bodyHtml;
    foot.innerHTML = footHtml;
    foot.hidden = !footHtml;
  }

  function focusFirst() {
    const target = body.querySelector(".setup-choice, input") || foot.querySelector(".btn-primary:not([disabled])")
      || foot.querySelector(".btn:not([disabled])") || document.getElementById("setupSkipBtn");
    target?.focus({ preventScroll: true });
  }

  function go(next) {
    step = next;
    render();
  }

  function render() {
    const token = ++renderToken;
    ({ welcome: renderWelcome, rclone: renderRclone, remote: renderRemote, test: renderTest, tmdb: renderTmdb, done: renderDone })[step](token);
    focusFirst();
  }

  // --- Steps -----------------------------------------------------------------

  function renderWelcome() {
    paint(`
      <p class="folder-hint">Lumex plays videos from this computer or streams them from cloud storage that
        <strong>rclone</strong> encrypts on your device. How do you want to start?</p>
      <div class="setup-choices">
        ${choice("choose-local", "local", "Use local files only", "Add videos or folders from this computer. No account or rclone needed.")}
        ${choice("choose-cloud", "cloud", "Connect encrypted cloud storage", `Stream from an rclone crypt remote (<code class="setup-mono">${escapeHtml(remote())}</code>) on any provider rclone supports.`)}
      </div>
      <p class="folder-hint">You can reopen this from <strong>Settings → Cloud storage</strong> at any time.</p>`, "");
  }

  async function renderRclone(token) {
    paint(status("busy", "Looking for rclone…"), btn("back-welcome", "Back", { back: true }) + btn("noop", "Continue", { primary: true, disabled: true }));
    let info;
    try { info = await bridge.setupDetectRclone(); } catch (err) { info = { found: false, error: err?.message }; }
    if (token !== renderToken) return;
    if (info.found) {
      const source = info.source === "bundled" ? "Bundled with Lumex (Lumex Drive)" : info.source === "custom" ? "Set by LUMEX_RCLONE_BIN" : "Installed on this computer";
      paint(`
        ${status("ok", info.version ? `rclone ${escapeHtml(info.version)} found` : "rclone found", `${source}<br><code>${escapeHtml(info.path)}</code>`)}
        <p class="folder-hint">Lumex uses rclone to read and decrypt your cloud library.</p>`,
        btn("back-welcome", "Back", { back: true }) + btn("to-remote", "Continue", { primary: true }));
      focusFirst();
      return;
    }
    const install = isWin()
      ? { label: "Install with WinGet in PowerShell:", cmd: "winget install --id Rclone.Rclone -e", after: "Then click <strong>Check again</strong>; Lumex also finds WinGet, Scoop, and Chocolatey installs without a restart." }
      : { label: "Install with Homebrew in Terminal:", cmd: "brew install rclone", after: "Then click <strong>Check again</strong>. Lumex also looks in /opt/homebrew/bin and /usr/local/bin." };
    paint(`
      ${status(info.error ? "error" : "warn", info.error ? "rclone didn't start" : "rclone isn't installed", escapeHtml(info.error || "Lumex needs rclone to reach encrypted cloud storage. Local files work without it."))}
      <p class="setup-section-title">${install.label}</p>
      ${commands([install.cmd])}
      <p class="folder-hint">${install.after}</p>
      <a href="${RCLONE_INSTALL_URL}" target="_blank" rel="noopener noreferrer">Other ways to install rclone</a>`,
      btn("back-welcome", "Back", { back: true }) + btn("recheck", "Check again", { primary: true }));
    focusFirst();
  }

  async function renderRemote(token) {
    paint(status("busy", `Looking for ${escapeHtml(remote())}…`), btn("back-rclone", "Back", { back: true }) + btn("noop", "Continue", { primary: true, disabled: true }));
    let info;
    try { info = await bridge.setupCheckRemote(); } catch (err) { info = { exists: false, remotes: [], error: err?.message }; }
    if (token !== renderToken) return;
    const r = escapeHtml(remote());
    const back = btn("back-rclone", "Back", { back: true });

    if (info.error) {
      paint(`${status("error", "rclone couldn't list your remotes", escapeHtml(info.error))}
        ${info.errorKind === "config-encrypted"
          ? `<p class="folder-hint">Set <code class="setup-mono">RCLONE_CONFIG_PASS</code> for Lumex or remove the config password in <code class="setup-mono">rclone config</code>, then check again.</p>`
          : ""}
        ${docsLink()}`, back + btn("recheck", "Check again", { primary: true }));
      focusFirst();
      return;
    }
    if (info.exists && info.isCrypt) {
      paint(`${status("ok", `Found ${r}`, "An encrypted crypt remote. Next, Lumex lists its top folder to confirm the connection and keys work.")}`,
        back + btn("to-test", "Test connection", { primary: true }));
      focusFirst();
      return;
    }

    const others = (info.remotes || []).filter((item) => item.name !== remote());
    const remoteList = others.length
      ? `<p class="setup-section-title">Remotes already in your rclone config</p>
         <ul class="setup-remotes">${others.map((item) => `<li><code>${escapeHtml(item.name)}</code>${item.type ? ` ${escapeHtml(item.type)}` : ""}</li>`).join("")}</ul>`
      : "";
    const baseExample = escapeHtml(others.find((item) => item.type && item.type !== "crypt")?.name || "cloud:");
    const confPath = isWin() ? "%APPDATA%\\rclone\\rclone.conf" : "~/.config/rclone/rclone.conf";
    const intro = info.exists
      ? status("warn", `${r} isn't an encrypted remote`, `It's set up as <code>${escapeHtml(info.type || "unknown")}</code>. Lumex expects a <code>crypt</code> remote so files and names are encrypted on this computer. Rename it in <code>rclone config</code>, then create ${r} as a crypt remote wrapping it.`)
      : status("warn", `No ${r} remote yet`, "Lumex reads your library from an rclone crypt remote with this name. Lumex doesn't create remotes or handle your encryption keys itself.");
    paint(`
      ${intro}
      ${remoteList}
      <p class="setup-section-title">Already use Lumex on another computer?</p>
      <p class="folder-hint">Copy its <code class="setup-mono">rclone.conf</code> to <code class="setup-mono">${escapeHtml(confPath)}</code> over a private channel. It holds the keys for your library.</p>
      <p class="setup-section-title">Starting fresh? In a terminal, run</p>
      ${commands(["rclone config"])}
      <ol class="setup-steps">
        <li>${others.some((item) => item.type && item.type !== "crypt") ? `Use an existing storage remote such as <code>${baseExample}</code>, or choose` : "Choose"} <strong>n</strong> to add your storage provider (for example <code>cloud</code>).</li>
        <li>Choose <strong>n</strong> again, name it <code>${escapeHtml(state.remoteName)}</code>, and pick storage type <strong>crypt</strong>.</li>
        <li>For the remote to encrypt, enter <code>${baseExample}EncryptedMedia</code>. Keep the standard filename and directory encryption.</li>
        <li>Let rclone generate both passwords (<strong>g</strong>) and <strong>save them in a password manager</strong>. Without them, the library can't be decrypted.</li>
      </ol>
      <p class="folder-hint">Then create the library folder:</p>
      ${commands([`rclone mkdir ${remote()}`])}
      ${docsLink("Full setup guide with provider examples")}`,
      back + btn("recheck", "Check again", { primary: true }));
    focusFirst();
  }

  async function renderTest(token) {
    paint(status("busy", `Connecting to ${escapeHtml(remote())}…`, "Listing the top folder. This can take a few seconds."),
      btn("back-remote", "Back", { back: true }) + btn("noop", "Continue", { primary: true, disabled: true }));
    let result;
    try { result = await bridge.setupTestRemote(); } catch (err) { result = { ok: false, kind: "unknown", message: err?.message || "The test failed.", hint: "", commands: [], detail: "" }; }
    if (token !== renderToken) return;
    const back = btn("back-remote", "Back", { back: true });
    if (result.ok) {
      const seconds = Math.max(0.1, (result.elapsedMs || 0) / 1000).toFixed(1);
      const found = result.entries ? `Found ${result.entries} item${result.entries === 1 ? "" : "s"} at the top level` : "The library folder is empty, ready for your first upload";
      paint(status("ok", escapeHtml(result.message), `${found} (${seconds}s).`), back + btn("to-tmdb", "Continue", { primary: true }));
      focusFirst();
      return;
    }
    paint(`
      ${status("error", escapeHtml(result.message), escapeHtml(result.hint))}
      ${commands(result.commands)}
      ${result.detail ? `<details class="setup-details"><summary>rclone output</summary><pre>${escapeHtml(result.detail)}</pre></details>` : ""}
      ${docsLink("Troubleshooting in the setup guide")}`,
      back + btn("retest", "Test again", { primary: true }));
    focusFirst();
  }

  /** After the TMDB step: local files are ready to add, cloud storage has one more choice. */
  function afterTmdb() {
    if (local) finish("local", "add-local");
    else go("done");
  }

  /** Skips the step when this computer already has a key. */
  async function toTmdb() {
    const token = ++renderToken;
    let configured = false;
    try { configured = Boolean((await bridge.getTmdbKeyStatus())?.configured); } catch { /* Offer the step. */ }
    if (token !== renderToken) return;
    if (configured) afterTmdb();
    else go("tmdb");
  }

  const tmdbBack = () => btn(local ? "back-welcome" : "back-test", "Back", { back: true });

  function renderTmdb() {
    paint(`
      <p class="folder-hint">A free TMDB key adds descriptions, cast, backdrops, TV show artwork and movie suggestions.
        Everything else works without one.</p>
      <label class="field"><span>API key</span>
        <input id="setupTmdbKey" type="password" maxlength="2048" autocomplete="off" spellcheck="false" aria-describedby="setupTmdbError setupTmdbHint" />
      </label>
      <p class="folder-error" id="setupTmdbError" role="alert"></p>
      <p class="folder-hint" id="setupTmdbHint">Paste your API key or API read access token. It is kept encrypted on this computer.
        You can also add it later under <strong>Settings → TMDB</strong>.</p>
      <a href="${TMDB_KEY_URL}" target="_blank" rel="noopener noreferrer">Get a free key from TMDB</a>`,
      tmdbBack() + btn("skip-tmdb", "Skip") + btn("save-tmdb", "Check and save", { primary: true }));
  }

  async function saveTmdb() {
    const input = document.getElementById("setupTmdbKey");
    const error = document.getElementById("setupTmdbError");
    const button = foot.querySelector('[data-setup="save-tmdb"]');
    if (!input || !button || button.disabled) return;
    const key = input.value.trim();
    error.textContent = key ? "" : "Paste your key first, or choose Skip.";
    if (!key) { input.focus(); return; }
    const token = renderToken;
    input.readOnly = button.disabled = true;
    button.textContent = "Checking…";
    let result;
    try { result = await bridge.saveTmdbKey(key); } catch { result = { ok: false, error: "Could not save the key. Try again." }; }
    if (token !== renderToken) return;
    if (!result.ok) {
      input.readOnly = button.disabled = false;
      button.textContent = "Check and save";
      error.textContent = result.error;
      input.focus();
      return;
    }
    renderToken += 1;
    paint(status("ok", "TMDB accepted the key", "It is saved on this computer."), btn("after-tmdb", "Continue", { primary: true }));
    focusFirst();
  }

  function renderDone() {
    paint(`
      ${status("ok", `${escapeHtml(remote())} is connected`, "Load your encrypted library, or add videos from this computer.")}
      <div class="setup-choices">
        ${choice("finish-sync", "sync", "Sync Library from Cloud", "List the videos in your encrypted library. Use it again after adding files outside Lumex.")}
        ${choice("finish-local", "folder", "Add a local folder", "Keep videos on this computer in place, alongside your cloud library.")}
      </div>`, "");
  }

  // --- Actions ---------------------------------------------------------------

  let finishing = false;
  async function finish(outcome, action) {
    if (finishing) return;
    finishing = true;
    try { await bridge.setupFinish(outcome); } catch { /* The flag is best effort; the wizard still closes. */ }
    finishing = false;
    if (dialog.open) dialog.close();
    if (action) window.dispatchEvent(new CustomEvent("lumex:setup-action", { detail: { action } }));
  }

  async function copy(button) {
    const text = button.dataset.copy || "";
    let ok = false;
    try { ok = Boolean((await bridge.copyText(text))?.ok); } catch { ok = false; }
    button.textContent = ok ? "Copied" : "Copy failed";
    setTimeout(() => { if (button.isConnected) button.textContent = "Copy"; }, 1500);
  }

  dialog.addEventListener("click", (event) => {
    const copyBtn = event.target.closest("button[data-copy]");
    if (copyBtn) { copy(copyBtn); return; }
    const target = event.target.closest("[data-setup]");
    if (!target || target.disabled) return;
    switch (target.dataset.setup) {
      case "choose-local": local = true; void toTmdb(); break;
      case "choose-cloud": local = false; go("rclone"); break;
      case "back-welcome": go("welcome"); break;
      case "back-rclone": go("rclone"); break;
      case "back-remote": go("remote"); break;
      case "to-remote": go("remote"); break;
      case "to-test": go("test"); break;
      case "back-test": go("test"); break;
      case "to-tmdb": void toTmdb(); break;
      case "save-tmdb": void saveTmdb(); break;
      case "skip-tmdb": case "after-tmdb": afterTmdb(); break;
      case "recheck": case "retest": render(); break;
      case "finish-sync": finish("cloud", "sync"); break;
      case "finish-local": finish("cloud", "add-local"); break;
      default: break;
    }
  });
  dialog.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.target.id !== "setupTmdbKey") return;
    event.preventDefault();
    void saveTmdb();
  });
  // Past the cloud test, or after choosing local files, setup itself is done.
  const outcome = () => step === "done" || step === "tmdb" ? (local ? "local" : "cloud") : "skipped";
  document.getElementById("setupSkipBtn").addEventListener("click", () => finish(outcome()));
  // Esc skips, like the Skip button, so a dismissed wizard doesn't return on every launch.
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    finish(outcome());
  });
  dialog.addEventListener("close", () => {
    renderToken += 1;
    // A typed key does not outlive the window.
    const key = document.getElementById("setupTmdbKey");
    if (key) key.value = "";
  });

  async function open(startStep = "welcome") {
    try { state = { ...state, ...(await bridge.getSetupState()) }; } catch { /* Keep defaults. */ }
    step = startStep;
    local = false;
    if (!dialog.open) dialog.showModal();
    render();
  }

  document.getElementById("settingsSetupBtn")?.addEventListener("click", () => {
    document.getElementById("settingsDialog")?.close();
    open();
  });

  // Wait for the startup splash to hand off to the library before opening on first run.
  function afterSplash() {
    return new Promise((resolve) => {
      const splash = () => document.getElementById("startupLoading");
      if (!splash()) return resolve();
      const observer = new MutationObserver(() => { if (!splash()) { observer.disconnect(); resolve(); } });
      observer.observe(document.body, { childList: true, subtree: true });
      setTimeout(() => { observer.disconnect(); resolve(); }, 10_000);
    });
  }

  (async () => {
    let initial;
    try { initial = await bridge.getSetupState(); } catch { return; }
    if (!initial?.shouldShow) return;
    await afterSplash();
    // Another modal (e.g. a drag-and-drop Add) may already be up; don't stack on top of it.
    if (document.querySelector("dialog[open]")) return;
    open();
  })();
})();
