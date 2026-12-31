(() => {
  const KEYS = [
    "localAi",
    "remoteHost",
    "cloudSync",
    "deepCleanTools",
    "publicGateway",
    "localControl",
    "tizenTv",
    "diagnostics",
  ];

  const DEFAULTS = Object.freeze({
    localAi: false,
    remoteHost: false,
    cloudSync: false,
    deepCleanTools: false,
    publicGateway: false,
    localControl: false,
    tizenTv: false,
    diagnostics: false,
  });

  let state = { features: { ...DEFAULTS }, migrated: [] };
  let loaded = false;
  let subscribed = false;
  const listeners = new Set();

  function normalize(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    const out = {};
    for (const key of KEYS) out[key] = Boolean(src[key]);
    return out;
  }

  function applyDom(root = document) {
    const features = state.features;
    if (document.body) {
      for (const key of KEYS) {
        document.body.classList.toggle(`lab-${key}`, Boolean(features[key]));
      }
    }
    const nodes = root.querySelectorAll("[data-lab]");
    for (const el of nodes) {
      const spec = (el.getAttribute("data-lab") || "").trim();
      if (!spec) continue;
      // Support comma-separated keys (visible when ANY listed lab is enabled) or single key.
      const keys = spec.split(",").map((s) => s.trim()).filter(Boolean);
      const visible = keys.some((k) => Boolean(features[k]));
      el.hidden = !visible;
    }
    // Hide nav group headings if all sibling items in that group are hidden.
    const settingsNav = document.getElementById("settingsNav");
    if (settingsNav) {
      const children = Array.from(settingsNav.children);
      for (let i = 0; i < children.length; i++) {
        const el = children[i];
        if (!el.classList.contains("settings-nav-group")) continue;
        let hasVisibleItem = false;
        for (let j = i + 1; j < children.length; j++) {
          if (children[j].classList.contains("settings-nav-group")) break;
          if (!children[j].hidden) {
            hasVisibleItem = true;
            break;
          }
        }
        el.hidden = !hasVisibleItem;
      }
    }
  }

  function setState(next) {
    const prev = state.features;
    const features = normalize(next && next.features ? next.features : next);
    const migrated = Array.isArray(next && next.migrated) ? [...next.migrated] : state.migrated;
    const changed = KEYS.filter((k) => features[k] !== prev[k]);
    state = { features, migrated };
    loaded = true;
    applyDom();
    if (changed.length > 0 || !subscribed) {
      for (const fn of [...listeners]) {
        try {
          fn(get(), state, changed);
        } catch {
          // Ignore subscriber errors
        }
      }
    }
  }

  function ensureSubscribed() {
    if (subscribed) return;
    if (window.lumex && typeof window.lumex.onLabsChanged === "function") {
      subscribed = true;
      window.lumex.onLabsChanged((nextState) => {
        setState(nextState);
      });
    }
  }

  async function load() {
    ensureSubscribed();
    if (!window.lumex || typeof window.lumex.getLabsSettings !== "function") {
      applyDom();
      return get();
    }
    try {
      const res = await window.lumex.getLabsSettings();
      setState(res);
    } catch {
      applyDom();
    }
    return get();
  }

  async function set(patch) {
    if (!window.lumex || typeof window.lumex.updateLabsSettings !== "function") return get();
    const res = await window.lumex.updateLabsSettings(patch);
    setState(res);
    return get();
  }

  async function setAll(enabled) {
    if (!window.lumex || typeof window.lumex.setAllLabsEnabled !== "function") return get();
    const res = await window.lumex.setAllLabsEnabled(Boolean(enabled));
    setState(res);
    return get();
  }

  function get() {
    return { ...state.features };
  }

  function getState() {
    return { features: { ...state.features }, migrated: [...state.migrated] };
  }

  function isEnabled(key) {
    return Boolean(state.features[key]);
  }

  function onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  window.LumexLabs = {
    KEYS,
    DEFAULTS,
    isLoaded: () => loaded,
    get,
    getState,
    isEnabled,
    load,
    set,
    setAll,
    onChange,
    applyDom,
  };
})();
