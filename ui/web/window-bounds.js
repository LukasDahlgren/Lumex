(function () {
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get("app") !== "1") return;
    const reqW = parseInt(params.get("w") || "", 10);
    const reqH = parseInt(params.get("h") || "", 10);
    const hasCustom = (Number.isFinite(reqW) && reqW > 0) || (Number.isFinite(reqH) && reqH > 0);
    window.history.replaceState(null, "", (window.location.pathname || "/") + (window.location.hash || ""));
    if (!hasCustom && localStorage.getItem("gwatch.windowSized") === "1") return;
    const applyDefaultBounds = () => {
      if (!(window.outerWidth > 0 && window.outerHeight > 0)) return;
      const aw = screen.availWidth || 1280;
      const ah = screen.availHeight || 860;
      const al = screen.availLeft || 0;
      const at = screen.availTop || 0;
      const desiredW = Number.isFinite(reqW) && reqW > 0 ? reqW : 1280;
      const desiredH = Number.isFinite(reqH) && reqH > 0 ? reqH : 860;
      const tw = Math.min(desiredW, Math.floor(aw * 0.90));
      const th = Math.min(desiredH, Math.floor(ah * 0.88));
      if (Math.abs(window.outerWidth - tw) > 60 || Math.abs(window.outerHeight - th) > 60) {
        window.resizeTo(tw, th);
        window.moveTo(al + Math.floor((aw - tw) / 2), at + Math.floor((ah - th) / 2));
      }
      if (!hasCustom) {
        localStorage.setItem("gwatch.windowSized", "1");
      }
    };
    if (window.outerWidth > 0 && window.outerHeight > 0) {
      applyDefaultBounds();
    } else {
      window.addEventListener("load", applyDefaultBounds, { once: true });
    }
  } catch {}
})();
