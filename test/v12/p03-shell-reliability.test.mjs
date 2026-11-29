import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const repo=process.env.P03_REPO || path.resolve(import.meta.dirname,'../..');
const win=process.platform==='win32';
const root=await fs.mkdtemp(path.join(os.tmpdir(),'p03-shell-'));
const cwd=path.join(root,'cwd space'), home=path.join(root,'home');
await fs.mkdir(cwd,{recursive:true});await fs.mkdir(home,{recursive:true});
Object.assign(process.env,{HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,MCP_DEVICE_CONFIG_DIR:path.join(home,'config'),MCP_DEVICE_REMOTE:'true',DO_NOT_TRACK:'1',XDG_CONFIG_HOME:home,XDG_DATA_HOME:home,XDG_CACHE_HOME:home});
const shells=win?[path.join(process.env.SystemRoot||'C:\\Windows','System32','cmd.exe'),path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe')]:['/bin/bash'];
const imp=rel=>import(pathToFileURL(path.join(repo,rel)).href);
const {configManager}=await imp('dist/config-manager.js');
const {GatewayToolAdapter}=await imp('dist/device/gateway-tool-adapter.js');
const terminal=await imp('dist/terminal-manager.js');
const manager=new terminal.TerminalManager();
const adapter=new GatewayToolAdapter(undefined,{allowedRoots:[root],pathValidator:async value=>value});
const bytes=Buffer.from('5030322d410ae697a5e69cac20e1bb8720f09f99822065cc810a5030322d420a','hex');
await fs.writeFile(path.join(cwd,'file with space.cjs'),"const b=Buffer.from('"+bytes.toString('hex')+"','hex');let i=0;const t=setInterval(()=>{process.stdout.write(b.subarray(i,i+2));i+=2;if(i>=b.length)clearInterval(t)},10);");
await fs.writeFile(path.join(cwd,'streams.cjs'),"process.stdout.write(Buffer.from('410a','hex'));process.stderr.write(Buffer.from('420a','hex'));");
await fs.writeFile(path.join(cwd,'invalid.cjs'),"process.stdout.write(Buffer.from('61ff62','hex'));");
await configManager.updateConfig({allowedDirectories:[root],blockedCommands:[],telemetryEnabled:false,defaultShell:shells[0]});
process.env.SHELL=shells[0];
const shellCall=(command,working_directory=cwd)=>adapter.call('shell_execute',{command,working_directory,timeout_ms:3000});
const failure=async(p,code)=>{let r;try{r=await p;}catch(e){assert.equal(e.code,code,String(e));return;}assert.equal(r.errorCode??r.error_code,code,JSON.stringify(r));};
test.after(async()=>{await fs.rm(root,{recursive:true,force:true,maxRetries:8,retryDelay:100});});
test('R02 gateway cwd is rejected distinctly from a missing executable',async()=>{
 await failure(shellCall('echo never',path.join(root,'absent')),'INVALID_CWD');
});
test('R02 terminal cwd',async()=>{
 const r=await manager.executeCommand('echo never',300,shells[0],false,path.join(root,'absent'));
 assert.equal(r.pid,-1);assert.equal(r.errorCode,'INVALID_CWD',JSON.stringify(r));
});
test('R03 explicit invalid configured shell is not silently replaced by SHELL',async()=>{
 const missing=path.join(root,win?'missing.exe':'missing-shell');
 await configManager.updateConfig({defaultShell:missing});
 try{
  await failure(shellCall('echo never'),'MISSING_EXECUTABLE');
  const r=await manager.executeCommand('echo never',300,missing,false,cwd);
  assert.equal(r.pid,-1);assert.equal(r.errorCode,'MISSING_EXECUTABLE',JSON.stringify(r));
 }finally{await configManager.updateConfig({defaultShell:shells[0]});}
});
test('R04 canonical child PATH and PATHEXT, no longest path heuristic',{skip:!win},async()=>{
 const trusted=path.join(root,'trusted-bin'),other=path.join(root,'untrusted-longer-path-name');
 await fs.mkdir(trusted,{recursive:true});
 await fs.writeFile(path.join(trusted,'trusted-probe.cmd'),'@echo TRUSTED-PATH\r\n');
 const env=terminal.buildSpawnEnv({Path:trusted,PATH:other+';'+other,pathext:'.CPL',SystemRoot:process.env.SystemRoot});
 assert.equal(Object.keys(env).filter(k=>k.toUpperCase()==='PATH').length,1);
 assert.equal(env.PATH,trusted);
 assert.equal(Object.keys(env).filter(k=>k.toUpperCase()==='PATHEXT').length,1);
 assert.match(env.PATHEXT,/(^|;)\.EXE(;|$)/);
 assert.match(env.PATHEXT,/(^|;)\.CMD(;|$)/);
 const probe=spawnSync(shells[0],['/d','/s','/c','trusted-probe'],{cwd,env,encoding:'utf8',windowsVerbatimArguments:true});
 assert.equal(probe.status,0,probe.stderr);
 assert.equal(probe.stdout.trim(),'TRUSTED-PATH');
});
for(const shell of shells){
 const label=path.basename(shell);
 test('R01/R05/R06/R07/H05 exact split UTF8 and quoted filename '+label,async()=>{
  await configManager.updateConfig({defaultShell:shell});
  // Deliberately keep inherited SHELL on the first shell. Config must win.
  const r=await shellCall('node "file with space.cjs"');
  assert.equal(r.exitCode,0,JSON.stringify(r));
  assert.equal(path.resolve(r.shellResolved),path.resolve(shell),JSON.stringify(r));
  assert.deepEqual(Buffer.from(r.stdout),bytes);
  const direct=await manager.executeCommand('node "file with space.cjs"',1500,shell,false,cwd);
  assert(direct.pid>0,JSON.stringify(direct));
  assert.deepEqual(Buffer.from(direct.output),bytes);
 });
 test('R08 invalid UTF8 and R09/R10 exact exit codes and independent streams '+label,async()=>{
  await configManager.updateConfig({defaultShell:shell});
  const invalid=await shellCall('node invalid.cjs');
  assert.equal(invalid.stdoutEncodingLoss,true,JSON.stringify(invalid));
  });
 test('R09/R10 exit and independent streams '+label,async()=>{
  await configManager.updateConfig({defaultShell:shell});
 const streams=await shellCall('node streams.cjs');
  assert.equal(streams.stdout,'A\n');assert.equal(streams.stderr,'B\n');
  assert.equal(streams.stdoutEncodingLoss,false);assert.equal(streams.stderrEncodingLoss,false);
  for(const code of [0,1,2,127,255]){
   const r=await shellCall('exit '+code);
   assert.equal(r.exitCode,code,JSON.stringify(r));
  }
 });
}
