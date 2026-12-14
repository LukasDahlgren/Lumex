const brandMacHelpers = require("./brand-mac-helpers.cjs");
const { applyLumexFuses } = require("./electron-fuses.cjs");

// electron-builder signs after this hook returns, so everything that changes the
// bundle (helper branding, the Drive helper, Electron fuses) has to happen here.
module.exports = async function afterPack(context) {
  await brandMacHelpers(context);
  await applyLumexFuses(context);
};
