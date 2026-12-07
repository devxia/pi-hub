import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

/** One installation for SDK, CLI and launcher subprocesses. */
const repository = fileURLToPath(new URL('../../', import.meta.url));
const location = 'node_modules/@earendil-works/pi-coding-agent';
const lock = JSON.parse(readFileSync(join(repository, 'package-lock.json'), 'utf8'));
const packagePath = realpathSync(join(repository, location));
const installed = JSON.parse(readFileSync(join(packagePath, 'package.json'), 'utf8'));
const version = installed.version;
const expected = process.env.PI_HUB_TEST_PI_VERSION;
if (version !== lock.packages[location]?.version || (expected && version !== expected)) {
  throw Error('Pi test version mismatch. Run npm ci and use the same installation throughout the test run.');
}
if (Number(process.versions.node.split('.')[0]) < 24) throw Error('Pi tests require Node 24+.');

const rootExport = installed.exports['.'];
export const piInstallation = Object.freeze({
  version,
  packagePath,
  launcher: realpathSync(join(repository, 'node_modules/.bin/pi')),
  cli: realpathSync(join(packagePath, typeof installed.bin === 'string' ? installed.bin : installed.bin.pi)),
  sdk: realpathSync(join(packagePath, typeof rootExport === 'string' ? rootExport : rootExport.import)),
  node: realpathSync(process.execPath),
});

export function piVersionReceipt() {
  return { installed: version, node: process.versions.node, checkedAt: new Date().toISOString() };
}
