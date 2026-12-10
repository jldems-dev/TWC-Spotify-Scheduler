const path = require("node:path");
const electronPackage = require.resolve("electron/package.json");
const { version: electronVersion } = require(electronPackage);
const { productName, version } = require("./package.json");
const { channel, releaseBase } = require("./client-updater.cjs");

module.exports = {
  appId: "com.twcstafford.spotifyremote",
  productName,
  electronVersion,
  ...(process.platform === "win32" && process.arch === "x64"
    ? { electronDist: path.join(path.dirname(electronPackage), "dist") }
    : {}),
  directories: { app: "remote-client", output: "release-remote" },
  extraResources: [
    { from: "assets", to: "assets", filter: ["branding/twc-stafford-logo.png", "spotify.png", "client-modal.css", "fonts/Poppins-Regular.ttf", "fonts/Poppins-Medium.ttf", "fonts/Poppins-Bold.ttf"] },
  ],
  files: ["main.cjs", "server-address.cjs", "discovery.cjs", "pairing-storage.cjs", "certificate-lifecycle.cjs", "trust-enrollment.cjs", "bootstrap-transport.cjs", "bootstrap-enrollment.cjs", "forget-operation.cjs", "mtls-transport.cjs", "preload.cjs", "connection.html", "connection.css", "connection.js", "client-updater.cjs", "release-notes.cjs", "audio-service.cjs", "system-audio.cjs", "system-audio-player.html", "system-audio-player.js", "dashboard-preload.cjs", "secure-dashboard-preload.cjs", "configuration-sync.cjs", "sync.html", "sync.js", "date-format.mjs", "package.json"],
  npmRebuild: false,
  publish: {
    provider: "generic",
    channel,
    url: releaseBase(`client-v${version}`),
  },
  win: {
    target: "nsis",
    icon: "assets/icons/app-icon-release.ico",
    artifactName: `${productName} Setup.exe`,
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    shortcutName: productName,
    installerIcon: "assets/icons/app-icon-release.ico",
    uninstallerIcon: "assets/icons/app-icon-release.ico",
    differentialPackage: false,
    runAfterFinish: false,
  },
};
