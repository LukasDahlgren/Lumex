(() => {
  "use strict";
  const controls = document.querySelector(".mac-window-controls");
  if (!controls) return;
  const focus = () => controls.classList.toggle("is-focused", document.hasFocus());
  window.addEventListener("focus", focus);
  window.addEventListener("blur", focus);
  focus();
  controls.addEventListener("click", (event) => {
    const button = event.target.closest("[data-window-action]");
    if (button && controls.contains(button)) window.gwatch?.windowAction?.(button.dataset.windowAction);
  });
  window.gwatch?.onWindowFullscreen?.((fullscreen) => {
    controls.hidden = fullscreen;
  });
})();
