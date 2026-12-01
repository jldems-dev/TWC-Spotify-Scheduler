// A terminal launched by an Electron host can inherit its Node-only mode.
delete process.env.ELECTRON_RUN_AS_NODE;
process.argv.splice(2, 0, __dirname, "--watch-client");
require("electron/cli.js");
