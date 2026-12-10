export const startupTrayArgument = "--startup-tray";

export function startsInTray(platform: NodeJS.Platform, packaged: boolean, args: string[],
  minimizeAtLogin: boolean, trayAvailable: boolean): boolean {
  return platform === "win32" && packaged && args.includes(startupTrayArgument) && minimizeAtLogin && trayAvailable;
}
