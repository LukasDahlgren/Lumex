/**
 * Connects a new device on the home network (app/src/main/home-share-server.ts).
 * A scanned QR code carries a one-use invite in the address's fragment; otherwise the code is typed.
 */

const MESSAGES = {
  invalid_code: "That code isn't right. Check it in Lumex and try again.",
  expired: "That code no longer works. Use the one shown in Lumex now.",
  rate_limited: "Too many tries. Wait a minute and try again.",
  bad_request: "Enter the six digits shown in Lumex.",
};
const INVITE_MESSAGE = "That QR code was already used or has expired. Scan the one shown in Lumex now, or enter the code.";

export function connectError(code, usedInvite = false) {
  if (usedInvite && code !== "rate_limited") return INVITE_MESSAGE;
  return MESSAGES[code] || "Could not reach Lumex. Make sure it is running, and that you are on the same Wi-Fi or connected to Tailscale.";
}

/** Only digits, shown as "482 913". */
export function formatCode(value) {
  const digits = String(value).replace(/\D/g, "").slice(0, 6);
  return digits.length > 3 ? `${digits.slice(0, 3)} ${digits.slice(3)}` : digits;
}

export function inviteFromHash(hash) {
  return /^#([A-Za-z0-9_-]{43})$/.exec(hash || "")?.[1] ?? null;
}

async function connect(credentials) {
  try {
    const response = await fetch("/login", {
      method: "POST",
      credentials: "same-origin",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      // An iPad says it is a Mac. Touch tells them apart in the device list.
      body: JSON.stringify({ ...credentials, touch: navigator.maxTouchPoints > 1 }),
    });
    if (response.ok) return { ok: true };
    return { ok: false, error: (await response.json().catch(() => null))?.error || "" };
  } catch {
    return { ok: false, error: "" };
  }
}

async function start() {
  const $ = (id) => document.getElementById(id);
  const input = $("codeInput");
  const button = $("connectBtn");
  const errorEl = $("connectError");
  const enter = () => window.location.replace("/");
  const showError = (message) => {
    errorEl.textContent = message;
    errorEl.hidden = !message;
  };
  let busy = false;
  const submit = async (credentials) => {
    if (busy) return;
    busy = true;
    button.disabled = true;
    button.textContent = "Connecting…";
    showError("");
    const result = await connect(credentials);
    if (result.ok) return enter();
    busy = false;
    button.disabled = false;
    button.textContent = "Connect";
    showError(connectError(result.error, Boolean(credentials.invite)));
    input.select();
  };

  input.addEventListener("input", () => { input.value = formatCode(input.value); });
  $("connectForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const code = input.value.replace(/\D/g, "");
    if (code.length !== 6) return showError(MESSAGES.bad_request);
    void submit({ code });
  });

  const invite = inviteFromHash(window.location.hash);
  if (window.location.hash) window.history.replaceState(null, "", "/login");
  // A link opened from another site arrives without the cookie, although this device is connected.
  const connected = await fetch("/api/session", { credentials: "same-origin" }).then((r) => r.ok, () => false);
  if (connected) return enter();
  if (invite) return submit({ invite });
  input.focus();
}

if (typeof document !== "undefined" && document.getElementById?.("connectForm")) void start();
