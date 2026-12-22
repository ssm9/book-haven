const { Arch } = require('electron-builder')
const { X_OK } = require('node:fs').constants
const { access } = require('node:fs/promises')
const { join } = require('node:path')

exports.default = async ({ arch, electronPlatformName, packager }) => {
  if (electronPlatformName !== process.platform || Arch[arch] !== process.arch) {
    throw new Error('Package on a native runner so the bundled aria2 matches the target OS and CPU.')
  }
  const bundle = join(packager.projectDir, '.local', 'aria2-bundle', `${process.platform}-${process.arch}`)
  const executable = process.platform === 'win32' ? 'aria2c.exe' : 'aria2c'
  try {
    await access(join(bundle, executable), X_OK)
    await Promise.all(['COPYING', 'SOURCES.txt', 'build-aria2.sh', 'aria2-1.37.0.tar.xz'].map((file) => access(join(bundle, file))))
    if (process.platform === 'linux') await access(join(bundle, 'openssl-3.5.10.tar.gz'))
  } catch {
    throw new Error(`The aria2 bundle for ${process.platform}-${process.arch} is missing or incomplete. Run scripts/build-aria2.sh before packaging.`)
  }
}
