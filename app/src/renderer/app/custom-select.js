/**
 * Custom select menus: a styled button and listbox that stand in for a native <select>, with
 * keyboard navigation and one menu open at a time. Extracted from app.js; app.js calls
 * `window.LumexCustomSelect.init(host)` before wiring its dropdowns.
 */
(() => {
"use strict";

function initCustomSelect(host) {
const { $ } = host;

let openCustomSelect = null;

function closeCustomSelect(restoreFocus = false) {
  if (!openCustomSelect) return;
  const { trigger, menu } = openCustomSelect;
  openCustomSelect = null;
  menu.hidden = true;
  trigger.setAttribute("aria-expanded", "false");
  if (restoreFocus && typeof trigger.focus === "function") {
    trigger.focus({ preventScroll: true });
  }
}

function positionCustomSelectMenu(trigger, menu) {
  if (typeof trigger.getBoundingClientRect !== "function") return;
  const rect = trigger.getBoundingClientRect();
  const margin = 8;
  const gap = 6;
  const minWidth = Number(menu.dataset?.minWidth) || 0;
  const width = Math.min(Math.max(rect.width, minWidth), window.innerWidth - margin * 2);
  const preferredLeft = menu.dataset?.align === "end" ? rect.right - width : rect.left;
  const left = Math.max(margin, Math.min(preferredLeft, window.innerWidth - width - margin));
  menu.style.left = `${Math.round(left)}px`;
  menu.style.width = `${Math.round(width)}px`;
  const menuHeight = menu.offsetHeight || 220;
  const spaceBelow = window.innerHeight - rect.bottom - margin - gap;
  const spaceAbove = rect.top - margin - gap;
  if (spaceBelow < menuHeight && spaceAbove > spaceBelow) {
    const top = Math.max(margin, rect.top - gap - Math.min(menuHeight, spaceAbove));
    menu.style.top = `${Math.round(top)}px`;
    menu.style.maxHeight = `${Math.max(120, Math.floor(spaceAbove))}px`;
  } else {
    menu.style.top = `${Math.round(rect.bottom + gap)}px`;
    menu.style.maxHeight = `${Math.max(120, Math.min(280, Math.floor(spaceBelow)))}px`;
  }
}

function openCustomSelectMenu(trigger, menu, focusMode = "selected") {
  if (trigger.disabled) return;
  if (openCustomSelect && openCustomSelect.menu !== menu) {
    closeCustomSelect(false);
  }
  const options = [...menu.querySelectorAll('[role="option"]:not(:disabled)')];
  if (!options.length) return;
  menu.hidden = false;
  trigger.setAttribute("aria-expanded", "true");
  positionCustomSelectMenu(trigger, menu);
  openCustomSelect = { trigger, menu };
  let target = options.find((opt) => opt.getAttribute("aria-selected") === "true") || options[0];
  if (focusMode === "first") target = options[0];
  else if (focusMode === "last") target = options[options.length - 1];
  target?.focus({ preventScroll: true });
}

function wireCustomSelect({ triggerId, menuId, onSelect }) {
  const trigger = $(triggerId);
  const menu = $(menuId);
  if (!trigger || !menu) return;

  trigger.addEventListener("click", (e) => {
    e.stopPropagation();
    if (openCustomSelect?.menu === menu) closeCustomSelect(false);
    else openCustomSelectMenu(trigger, menu, "selected");
  });

  trigger.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      e.stopPropagation();
      openCustomSelectMenu(trigger, menu, "selected");
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      openCustomSelectMenu(trigger, menu, "last");
    } else if (e.key === "Escape" && openCustomSelect?.menu === menu) {
      e.preventDefault();
      e.stopPropagation();
      closeCustomSelect(true);
    }
  });

  menu.addEventListener("click", (e) => {
    const option = e.target.closest?.('[role="option"]');
    if (!option || option.disabled) return;
    const value = option.dataset.value ?? "";
    closeCustomSelect(true);
    onSelect(value);
  });

  menu.addEventListener("keydown", (e) => {
    const options = [...menu.querySelectorAll('[role="option"]:not(:disabled)')];
    if (!options.length) return;
    const currentIdx = options.indexOf(document.activeElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      options[(currentIdx + 1 + options.length) % options.length].focus({ preventScroll: true });
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      options[(currentIdx - 1 + options.length) % options.length].focus({ preventScroll: true });
    } else if (e.key === "Home") {
      e.preventDefault();
      e.stopPropagation();
      options[0].focus({ preventScroll: true });
    } else if (e.key === "End") {
      e.preventDefault();
      e.stopPropagation();
      options[options.length - 1].focus({ preventScroll: true });
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeCustomSelect(true);
    } else if (e.key === "Tab") {
      closeCustomSelect(false);
    } else if (e.key === "Enter" || e.key === " ") {
      const focused = options[currentIdx];
      if (focused) {
        e.preventDefault();
        e.stopPropagation();
        focused.click();
      }
    }
  });
}

function syncSelectDropdown(selectId, triggerId, triggerTextId, menuId) {
  const select = $(selectId);
  const trigger = $(triggerId);
  const triggerText = $(triggerTextId);
  const menu = $(menuId);
  if (!select || !trigger || !triggerText || !menu) return;
  const options = Array.from(select.options || []);
  const selected = options.find((opt) => opt.value === select.value) || options[0];
  if (selected) triggerText.textContent = selected.textContent;
  trigger.disabled = Boolean(select.disabled || !options.length);
  if (typeof menu.replaceChildren !== "function") return;
  menu.replaceChildren();
  for (const opt of options) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "custom-select-option";
    btn.setAttribute("role", "option");
    btn.dataset.value = opt.value;
    btn.setAttribute("aria-selected", String(opt.value === select.value));
    const title = document.createElement("span");
    title.className = "custom-select-option-title";
    title.textContent = opt.textContent;
    btn.appendChild(title);
    btn.insertAdjacentHTML("beforeend", '<svg class="custom-select-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>');
    menu.appendChild(btn);
  }
}


return {
  /** `{ trigger, menu }` of the open menu, or null. */
  get openCustomSelect() { return openCustomSelect; },
  closeCustomSelect,
  wireCustomSelect,
  syncSelectDropdown,
};
}

window.LumexCustomSelect = { init: initCustomSelect };
})();
