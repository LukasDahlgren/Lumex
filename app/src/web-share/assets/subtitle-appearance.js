const key = "lumex.webshare.subtitleAppearance";

export function readSubtitleAppearance() {
  try {
    const saved = JSON.parse(localStorage.getItem(key) || "null");
    if (saved && typeof saved === "object") {
      return { color: saved.color === "yellow" ? "yellow" : "white", background: saved.background === true };
    }
  } catch { /* Use the default when storage is unavailable. */ }
  return null;
}

export function saveSubtitleAppearance(appearance) {
  localStorage.setItem(key, JSON.stringify(appearance));
}

export function renderSubtitleAppearance(target, { size, color, background }) {
  if (Number.isFinite(size)) target.style.setProperty("--sub-scale", String(size));
  target.classList.toggle("sub-yellow", color === "yellow");
  target.classList.toggle("sub-background", background);
}
