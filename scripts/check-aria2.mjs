import { execFile } from 'node:child_process'

const executable = process.argv[2] || 'aria2c'
execFile(executable, ['--version'], { timeout: 10000, windowsHide: true }, (error, stdout) => {
  if (error) {
    console.error('aria2c is unavailable. Install aria2 or pass its executable path.')
    process.exitCode = 1
    return
  }
  const version = /^aria2 version ([^\s]+)/m.exec(stdout)?.[1]
  const bittorrent = /Enabled Features:.*\bBitTorrent\b/i.test(stdout)
  if (!version || !bittorrent) {
    console.error('The executable did not report an aria2 version with BitTorrent support.')
    process.exitCode = 1
    return
  }
  console.log(`aria2 ${version}: BitTorrent support available`)
})
