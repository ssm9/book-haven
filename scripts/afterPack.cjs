// Applies Electron fuses to the packaged binary (RULES.md Rule 1 analog —
// security posture is set once at packaging time, not "later hardening").
// Without these, a packaged app can be relaunched as a general-purpose Node
// interpreter (ELECTRON_RUN_AS_NODE=1) or debugged via --inspect-brk against
// the trusted main process.
const { flipFuses, FuseVersion, FuseV1Options } = require('@electron/fuses')

exports.default = async function afterPack(context) {
  const { electronPlatformName, appOutDir } = context
  if (electronPlatformName === 'darwin') {
    // macOS: flipped via codesign step; electron-builder handles fuses there.
    return
  }
  await flipFuses(appOutDir + '/' + context.packager.appInfo.productFilename + '.exe', {
    version: FuseVersion.v1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.NodeCliInspect]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.OnlyLoadAppFromAsar]: true
  })
}
