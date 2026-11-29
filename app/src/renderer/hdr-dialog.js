(() => {
  "use strict";
  const bridge = window.gwatch;
  if (!bridge?.onHdrPrompt) return;
  const dialog = document.getElementById("hdrDialog");
  const actions = document.getElementById("hdrActions");
  let active = null;

  function finish(choice) {
    if (!active) return;
    const prompt = active;
    active = null;
    dialog.close();
    bridge.respondHdrPrompt(prompt.id, choice);
  }
  document.getElementById("closeHdrDialogBtn").addEventListener("click", () => {
    if (active) finish(active.cancelId);
  });
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (active) finish(active.cancelId);
  });
  // Also cancel if the dialog is closed programmatically, without a choice.
  dialog.addEventListener("close", () => {
    if (active && !dialog.open) finish(active.cancelId);
  });

  bridge.onHdrPrompt((prompt) => {
    if (active) finish(active.cancelId);
    active = prompt;
    dialog.dataset.tone = prompt.type;
    document.getElementById("hdrHeading").textContent = prompt.message;
    document.getElementById("hdrDetail").textContent = prompt.detail;
    document.getElementById("hdrFormat").textContent = prompt.format;
    actions.replaceChildren();
    // Keep Cancel on the left and the primary choice on the right.
    const order = prompt.buttons.map((_, index) => index).sort((a, b) => {
      const rank = (index) => index === prompt.cancelId ? -1 : index === prompt.defaultId ? 1 : 0;
      return rank(a) - rank(b);
    });
    let primary;
    for (const index of order) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = index === prompt.defaultId ? "btn btn-primary" : "btn";
      if (index === prompt.cancelId) button.classList.add("hdr-dialog-cancel");
      button.textContent = prompt.buttons[index];
      button.addEventListener("click", () => finish(index));
      actions.append(button);
      if (index === prompt.defaultId) primary = button;
    }
    dialog.showModal();
    primary?.focus();
  });
})();
