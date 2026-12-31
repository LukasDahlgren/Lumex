export function renderSubtitleAppearance(target, { size, color, background }) {
  if (Number.isFinite(size)) target.style.setProperty("--sub-scale", String(size));
  target.classList.toggle("sub-yellow", color === "yellow");
  target.classList.toggle("sub-background", background);
}
