import {piInstallation} from '../fixtures/pi-installation';
import {test,expect} from 'vitest';
import {mkdtemp,mkdir,writeFile,readFile,realpath,rename,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {findPackageJSON} from 'node:module';
import {dirname,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {openSessionManagement} from '../../src/session-management/service';
import {piConfiguration} from '../../src/session-management/pi-configuration';
import type {Result} from '../../src/session-management/interface';
const value=<T>(r:Result<T>):T=>{if(r.status==='failed')throw Error(r.error.message);return r.value;};
test('Pi SDK configuration preserves user resources and only removes the exact retired Hub extension',async()=>{
 const root=await mkdtemp(join(tmpdir(),'pi-sdk-config-')),agent=join(root,'agent'),app=join(root,'app');for(const p of [agent,app,join(root,'sessions')])await mkdir(p,{recursive:true});const legacy=join(app,'companion','extension.ts'),settings={theme:'dark',packages:['/user-package'],extensions:['/user-extension.ts',legacy],custom:{keep:true}};await writeFile(join(agent,'settings.json'),JSON.stringify(settings));
 const opened=await openSessionManagement(join(root,'db'),{sessionsRoot:join(root,'sessions'),runtime:{appData:app,agentDir:agent,hostAssetPath:resolve('src/terminal/sdk-host.mjs')}});const m=value(opened);
 try{expect(value(await m.getPiStatus()).configured).toBe(false);const reviewed=value(await m.inspectPi({mode:'launcher',piPath:piInstallation.launcher,nodePath:process.execPath}));expect(reviewed.compatibility, reviewed.error).toBe('supported');expect(await readFile(join(agent,'settings.json'),'utf8')).toBe(JSON.stringify(settings));const saved=value(await m.savePiConfiguration({reviewId:reviewed.reviewId!}));expect(saved.configured).toBe(true);expect(saved.legacyExtensionConfigured).toBe(false);expect(JSON.parse(await readFile(join(agent,'settings.json'),'utf8'))).toEqual({...settings,extensions:['/user-extension.ts']});expect(saved).not.toHaveProperty('baselineConfirmed');expect(saved).not.toHaveProperty('extensionPath');}
 finally{await m.close();await rm(root,{recursive:true,force:true});}
}, 45000);

test('a saved Pi launcher is rechecked after it switches installations', async () => {
 const root = await realpath(await mkdtemp(join(tmpdir(), 'pi-sdk-upgrade-')));
 const appData = join(root, 'app'), agentDir = join(root, 'agent');
 const launcher = join(root, 'pi'), replacement = join(root, 'next-pi');
 const config = piConfiguration({ appData, agentDir, hostAssetPath: resolve('src/terminal/sdk-host.mjs') });
 try {
  await symlink(piInstallation.launcher, launcher);
  const reviewed = value(await config.inspectPi({ mode: 'launcher', piPath: launcher, nodePath: piInstallation.node }));
  const saved = value(await config.savePiConfiguration({ reviewId: reviewed.reviewId! }));
  expect(saved.launch?.piPath).toBe(launcher);
  expect(saved.version).toBe(piInstallation.version);

  const pending = value(await config.inspectPi({ mode: 'launcher', piPath: piInstallation.launcher, nodePath: piInstallation.node }));
  const other = join(root, 'other-pi');
  await mkdir(other);
  await writeFile(join(other, 'package.json'), JSON.stringify({
   name: '@earendil-works/pi-coding-agent', version: '99.0.0', exports: { '.': './sdk.mjs' },
  }));
  const cli = join(other, 'cli.mjs');
  await writeFile(cli, '#!/usr/bin/env node\nconsole.log("99.0.0");\n', { mode: 0o700 });
  await writeFile(join(other, 'sdk.mjs'), 'export {};');
  await symlink(cli, replacement);
  await rename(replacement, launcher);

  expect(await config.ensureConfiguration()).toMatchObject({
   status: 'failed', error: { code: 'PI_MISSING', message: expect.stringContaining('SDK 接口') },
  });
  expect(value(await config.getPiStatus()).launch).toEqual(saved.launch);

  // Publish the same public API under a different version at the external installation boundary.
  const sdkUrl = pathToFileURL(piInstallation.sdk);
  const typebox = findPackageJSON('typebox', sdkUrl)!;
  await mkdir(join(other, 'node_modules'));
  await symlink(dirname(typebox), join(other, 'node_modules', 'typebox'));
  await writeFile(join(other, 'sdk.mjs'), `export * from ${JSON.stringify(sdkUrl.href)};`);
  expect(value(await config.ensureConfiguration())).toMatchObject({
   version: '99.0.0', launch: { piPath: launcher, cliPath: cli, externalSdk: { version: '99.0.0' } },
  });
  expect(value(await config.getPiStatus()).version).toBe('99.0.0');
  expect(value(await config.savePiConfiguration({ reviewId: pending.reviewId! })).version).toBe(piInstallation.version);
 } finally {
  await rm(root, { recursive: true, force: true });
 }
}, 90000);

test('browse and classification need no Pi setup and no global configuration is created',async()=>{
 const root=await mkdtemp(join(tmpdir(),'pi-sdk-browse-')),project=join(root,'project'),sessions=join(root,'sessions'),folder=join(sessions,'encoded');await mkdir(project);await mkdir(folder,{recursive:true});await writeFile(join(folder,'saved.jsonl'),[{type:'session',version:3,id:'browse',cwd:project},{type:'message',id:'u',parentId:null,message:{role:'user',content:'Native file',timestamp:1}}].map(e=>JSON.stringify(e)).join('\n')+'\n');const m=value(await openSessionManagement(join(root,'db'),{sessionsRoot:sessions}));
 try{const batch=value(await m.prepareImport({requestId:'import',path:project}))!;await expect.poll(async()=>value(await m.getImport({batchId:batch.id})).state).toBe('ready');const ready=value(await m.getImport({batchId:batch.id}));value(await m.selectImport({batchId:batch.id,selectedKeys:ready.candidates.map(c=>c.key)}));value(await m.commitImport({batchId:batch.id}));await expect.poll(async()=>value(await m.getImport({batchId:batch.id})).state).toBe('completed');const s=value(await m.getSnapshot()).sessions[0];expect(value(await m.getPreview({requestId:'preview',key:s.key})).messages[0].text).toBe('Native file');value(await m.setSessionClassification({requestId:'archive',key:s.key,classification:'archive',expectedRevision:s.classificationRevision??0}));expect(value(await m.getSnapshot()).sessions[0].classification).toBe('archive');const prepared=value(await m.prepareRename({key:s.key}));expect(value(await m.renameSession({requestId:'native-offline-name',key:s.key,identity:s.identity,expectedRevision:prepared.expectedRevision,name:'From graphical client'})).state).toBe('completed');const {SessionManager}=await import('@earendil-works/pi-coding-agent');expect(SessionManager.open(join(folder,'saved.jsonl')).getSessionName()).toBe('From graphical client');expect(value(await m.prepareDelete({key:s.key})).sourcePath).toBeTruthy();}
 finally{await m.close();await rm(root,{recursive:true,force:true});}
 // The first native name operation loads the real SDK.
}, 60000);
