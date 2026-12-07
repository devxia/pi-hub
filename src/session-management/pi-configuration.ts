import { inspectExternalSdk } from './external-sdk';
import { lock } from 'proper-lockfile';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID, createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  writeFile,
  rename,
  rm,
  lstat,
  realpath,
  access,
} from 'node:fs/promises';
import { dirname, join, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import {
  completed,
  failed,
  type PiStatus,
  type LaunchConfiguration,
  type Result,
} from './interface';
const exec = promisify(execFile);
export interface RuntimeOptions {
  appData: string;
  agentDir: string;
  hostAssetPath: string;
}
export async function atomicWrite(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, content, { mode: 0o600, flag: 'wx' });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}
const absolute = (p: unknown): p is string =>
  typeof p === 'string' && isAbsolute(p) && p.length < 4096 && !p.includes('\0');
const supportedNode = (s: string) => /^v(2[4-9]|[3-9]\d)\./.test(s.trim());
// Probe the selected Node and SDK in isolation, without opening a session or loading user resources.
const sdkProbe = `
  import { createRequire } from 'node:module';
  import { pathToFileURL } from 'node:url';
  const entry = process.argv[1];
  const pi = await import(pathToFileURL(entry).href);
  const exports = [
    'SessionManager', 'SettingsManager', 'ProjectTrustStore', 'hasTrustRequiringProjectResources',
    'createCodemodeExtension', 'createToolSearchExtension', 'createMcpExtension',
    'createAgentSessionServices', 'createAgentSessionFromServices', 'createAgentSessionRuntime',
    'InteractiveMode',
  ];
  if (exports.some((name) => typeof pi[name] !== 'function') ||
      typeof pi.SessionManager.open !== 'function' || typeof pi.SessionManager.create !== 'function' ||
      typeof pi.SettingsManager.create !== 'function' || typeof pi.InteractiveMode.prototype.run !== 'function') {
    process.exitCode = 1;
  } else {
    const { Type } = await import(pathToFileURL(createRequire(entry).resolve('typebox')).href);
    if (typeof Type?.Object !== 'function') process.exitCode = 1;
  }
`;
const invalid = (field: 'piPath' | 'nodePath' | 'settings', message: string): Result<never> => ({
  status: 'failed',
  error: { code: 'INVALID_REQUEST', field, message },
});
interface PiLaunch {
  launch: LaunchConfiguration;
  version: string;
  settingsBytes: string;
}
interface PiInspection {
  status: PiStatus;
  candidate?: PiLaunch;
}
export function piConfiguration(options: RuntimeOptions) {
  const savedPath = join(options.appData, 'pi-launch.json'),
    settingsPath = join(options.agentDir, 'settings.json'),
    legacyExtension = join(options.appData, 'companion', 'extension.ts');
  let review: (PiLaunch & { id: string }) | undefined;
  let busy = false;
  const settingsBytes = async () => {
    try {
      const s = await lstat(settingsPath);
      if (!s.isFile() || s.isSymbolicLink() || s.size > 1024 * 1024) throw Error();
      return await readFile(settingsPath, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return '{}';
      throw e;
    }
  };
  async function getPiStatus(): Promise<Result<PiStatus>> {
    let saved: Pick<PiStatus, 'launch' | 'version'> = {};
    try {
      saved = JSON.parse(await readFile(savedPath, 'utf8'));
    } catch {}
    let legacyExtensionConfigured = false;
    try {
      legacyExtensionConfigured =
        JSON.parse(await settingsBytes()).extensions?.includes(legacyExtension) === true;
    } catch {}
    return completed({
      launch: saved?.launch,
      version: saved?.version,
      configured: !!saved?.launch,
      compatibility: saved?.launch?.externalSdk ? 'supported' : 'unchecked',
      settingsPath,
      legacyExtension,
      legacyExtensionConfigured,
      instances: [],
    });
  }
  async function inspectLaunch(request: LaunchConfiguration): Promise<Result<PiInspection>> {
    if (
      !request ||
      Object.keys(request).some((k) => !['mode', 'piPath', 'nodePath'].includes(k)) ||
      (request.mode !== undefined && !['launcher', 'node'].includes(request.mode))
    )
      return failed('INVALID_REQUEST', '无效启动配置。');
    const mode = request.mode ?? 'launcher';
    let piPath = request.piPath,
      nodePath = request.nodePath;
    if (!piPath) {
      const candidates = [
        ...(process.env.PATH ?? '')
          .split(':')
          .filter(isAbsolute)
          .map((dir) => join(dir, 'pi')),
        join(homedir(), '.pi', 'agent', 'bin', 'pi'),
        '/usr/local/bin/pi',
        '/opt/homebrew/bin/pi',
      ];
      for (const p of [...new Set(candidates)])
        try {
          await access(p, constants.X_OK);
          piPath = p;
          break;
        } catch {}
    }
    if (!absolute(piPath)) return invalid('piPath', '请选择 Pi 启动文件的绝对路径。');
    let resolvedPiPath: string;
    try {
      resolvedPiPath = await realpath(piPath);
      if (!(await lstat(resolvedPiPath)).isFile()) throw Error();
    } catch {
      return invalid('piPath', 'Pi 文件不存在或不可访问。');
    }
    if (!nodePath) {
      const dirs = [
        ...(process.env.PATH ?? '').split(':'),
        join(homedir(), '.local', 'share', 'pi-node', 'current', 'bin'),
        '/usr/local/bin',
        '/opt/homebrew/bin',
      ];
      for (const dir of [...new Set(dirs)].filter((d) => isAbsolute(d)))
        try {
          const p = await realpath(join(dir, 'node'));
          const v = await exec(p, ['--version'], { timeout: 3000, maxBuffer: 4096 });
          if (supportedNode(v.stdout)) {
            nodePath = p;
            break;
          }
        } catch {}
    }
    if (!absolute(nodePath))
      return invalid('nodePath', '未找到 Node 24+，请填写 Node 可执行文件路径。');
    try {
      nodePath = await realpath(nodePath);
      if (
        !supportedNode(
          (await exec(nodePath, ['--version'], { timeout: 3000, maxBuffer: 4096 })).stdout,
        )
      )
        throw Error();
    } catch {
      return invalid('nodePath', 'Node 需要可执行且为24或更新版本。');
    }
    const env = {
      HOME: process.env.HOME ?? homedir(),
      PATH: dirname(nodePath) + ':/usr/bin:/bin:/usr/sbin:/sbin',
      PI_CODING_AGENT_DIR: options.agentDir,
      PI_OFFLINE: '1',
    };
    await mkdir(options.appData, { recursive: true, mode: 0o700 });
    const directory = await mkdtemp(join(options.appData, 'inspection-'));
    let version: string,
      cliPath: string,
      cliHash: string,
      launcherArgs: string[] = [];
    try {
      if (mode === 'node') {
        version = (
          await exec(nodePath, [resolvedPiPath, '--version'], {
            timeout: 10000,
            maxBuffer: 4096,
            env,
          })
        ).stdout.trim();
        cliPath = resolvedPiPath;
      } else {
        const output = join(directory, 'observations.jsonl'),
          preload = join(directory, 'observe.cjs');
        await writeFile(
          preload,
          `require('node:fs').appendFileSync(${JSON.stringify(output)},JSON.stringify({node:process.execPath,cli:process.argv[1],args:process.argv.slice(2)})+'\\n')`,
          { mode: 0o600 },
        );
        version = (
          await exec(resolvedPiPath, ['--version'], {
            timeout: 10000,
            maxBuffer: 4096,
            env: { ...env, NODE_OPTIONS: '--require ' + JSON.stringify(preload) },
          })
        ).stdout.trim();
        const s = await lstat(output);
        if (s.size > 16384) throw Error('启动器输出过大');
        const rows = (await readFile(output, 'utf8'))
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l));
        const nodes = await Promise.all(rows.map((r) => realpath(r.node))),
          entries = [...new Set(rows.map((r) => r.cli).filter(Boolean))] as string[];
        if (new Set(nodes).size !== 1 || entries.length !== 1) throw Error('不能确认实际运行时');
        if (nodePath !== nodes[0] && !supportedNode(
          (await exec(nodes[0], ['--version'], { timeout: 3000, maxBuffer: 4096 })).stdout,
        )) throw Error('启动器需要使用 Node 24+');
        nodePath = nodes[0];
        cliPath = await realpath(entries[0]);
        launcherArgs = rows[0].args.filter((a: string) => a !== '--version');
      }
      cliHash = createHash('sha256')
        .update(await readFile(cliPath))
        .digest('hex');
    } catch {
      return invalid('piPath', '无法检测 Pi 版本和运行入口，请核对 Pi/Node 路径。');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    if (launcherArgs.length)
      return invalid(
        'piPath',
        '此启动器附带了额外CLI参数，SDK入口不能静默丢弃，请使用无附加参数的Pi入口。',
      );
    const current = await getPiStatus();
    if (current.status === 'failed') return current;
    const incompatible = (error: string) => completed<PiInspection>({
      status: { ...current.value, configured: false, compatibility: 'incompatible', version, error },
    });
    const externalSdk = await inspectExternalSdk(cliPath, version);
    if (!externalSdk)
      return incompatible('无法从此 Pi 入口定位对应的公开 SDK，请检查 Pi 安装。');
    try {
      await exec(nodePath, ['--input-type=module', '--eval', sdkProbe, externalSdk.entryPath], {
        timeout: 25000,
        maxBuffer: 16384,
        cwd: options.appData,
        env: { ...env, PATH: dirname(nodePath) + ':/usr/bin:/bin:/usr/sbin:/sbin' },
      });
    } catch (error) {
      if ((error as { killed?: boolean }).killed)
        return invalid('piPath', '加载 Pi SDK 超时，请稍后重试启动配置检测。');
      return incompatible('此 Pi 安装无法加载 Hub 启动会话所需的 SDK 接口，请检查 Pi 和 Node。');
    }
    let bytes: string;
    try {
      bytes = await settingsBytes();
      const p = JSON.parse(bytes);
      if (
        !p ||
        Array.isArray(p) ||
        typeof p !== 'object' ||
        (p.extensions !== undefined &&
          (!Array.isArray(p.extensions) ||
            p.extensions.some((x: unknown) => typeof x !== 'string')))
      )
        throw Error();
    } catch {
      return invalid('settings', 'Pi设置无法读取或格式无效，请先修复设置文件。');
    }
    const launch = { mode, piPath, nodePath, cliPath, cliHash, externalSdk };
    return completed({
      status: { ...current.value, launch, version, compatibility: 'supported' },
      candidate: { launch, version, settingsBytes: bytes },
    });
  }
  async function inspectPi(request: LaunchConfiguration): Promise<Result<PiStatus>> {
    if (busy) return failed('INVALID_REQUEST', '正在核对启动配置，请稍后重试。');
    busy = true;
    review = undefined;
    try {
      const inspected = await inspectLaunch(request);
      if (inspected.status === 'failed') return inspected;
      const { status, candidate } = inspected.value;
      if (!candidate) return completed(status);
      review = { ...candidate, id: randomUUID() };
      return completed({ ...status, reviewId: review.id });
    } finally {
      busy = false;
    }
  }
  async function savePiConfiguration(request: { reviewId: string }): Promise<Result<PiStatus>> {
    if (busy || !review || request?.reviewId !== review.id)
      return failed('INVALID_REQUEST', '请先检测并审阅当前配置。');
    busy = true;
    try {
      const result = await persistLaunch(review);
      if (result.status === 'completed') review = undefined;
      return result;
    } finally {
      busy = false;
    }
  }
  async function persistLaunch(candidate: PiLaunch): Promise<Result<PiStatus>> {
    let release: (() => Promise<void>) | undefined;
    try {
      const bytes = await settingsBytes();
      if (bytes !== candidate.settingsBytes)
        return failed('RECORD_CHANGED', 'Pi设置已变化，请重新检测。');
      const settings = JSON.parse(bytes);
      if (settings.extensions?.includes(legacyExtension)) {
        let compromised = false;
        release = await lock(settingsPath, {
          realpath: false,
          onCompromised: () => {
            compromised = true;
          },
        });
        if (compromised || (await settingsBytes()) !== bytes)
          return failed('RECORD_CHANGED', 'Pi设置已变化。');
        settings.extensions = settings.extensions.filter((p: string) => p !== legacyExtension);
        await atomicWrite(settingsPath, JSON.stringify(settings, null, 2) + '\n');
      }
      await atomicWrite(
        savedPath,
        JSON.stringify({ launch: candidate.launch, version: candidate.version }, null, 2),
      );
      return getPiStatus();
    } catch {
      return failed('IMPORT_UNAVAILABLE', '启动配置未能保存，请检查目录权限后重试。');
    } finally {
      await release?.();
    }
  }
  let automatic: Promise<Result<PiStatus>> | undefined;
  async function detectAndSave(): Promise<Result<PiStatus>> {
    const current = await getPiStatus();
    if (current.status === 'failed') return current;
    // Managed launchers can switch releases while the old package still exists.
    const saved = current.value.launch;
    const detected = await inspectLaunch({
      mode: saved?.mode ?? 'launcher',
      piPath: saved?.piPath ?? '',
      nodePath: saved?.nodePath ?? '',
    });
    if (detected.status === 'failed')
      return {
        ...detected,
        error: {
          ...detected.error,
          code: 'PI_MISSING',
          message: '自动检测Pi或Node未完成：' + detected.error.message,
        },
      };
    const { status, candidate } = detected.value;
    if (!candidate)
      return failed('PI_MISSING', status.error ?? '未找到可用的 Pi 运行入口。');
    if (
      JSON.stringify(saved) === JSON.stringify(candidate.launch) &&
      current.value.version === candidate.version
    ) return current;
    return persistLaunch(candidate);
  }
  return {
    getPiStatus,
    inspectPi,
    savePiConfiguration,
    ensureConfiguration() {
      if (automatic) return automatic;
      if (busy) return Promise.resolve(failed('PI_MISSING', '正在核对启动配置，请稍后重试。'));
      busy = true;
      automatic = detectAndSave().finally(() => {
        busy = false;
        automatic = undefined;
      });
      return automatic;
    },
  };
}
