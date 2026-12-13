import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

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
const waitFor=async(predicate,timeoutMs=3000)=>{
 const deadline=Date.now()+timeoutMs;
 while(Date.now()<deadline){if(await predicate())return;await new Promise(resolve=>setTimeout(resolve,20));}
 throw new Error('Timed out waiting for test condition');
};
const nativeKill=process.kill.bind(process);
const processState=pid=>{
 if(win)return isProcessAlive(pid)?'RUNNING':'';
 const result=spawnSync('ps',['-o','stat=','-p',String(pid)],{encoding:'utf8'});
 return result.status===0?String(result.stdout||'').trim():'';
};
const isProcessAlive=pid=>{
 if(!pid)return false;
 if(!win){
  const state=processState(pid);
  return Boolean(state)&&!state.startsWith('Z');
 }
 try{nativeKill(pid,0);return true;}catch(error){return error?.code!=='ESRCH';}
};
const killTestTree=pid=>{
 if(!pid)return;
 if(win){
  const taskkill=path.join(process.env.SystemRoot||'C:\\Windows','System32','taskkill.exe');
  spawnSync(taskkill,['/PID',String(pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
 }else{
  try{nativeKill(-pid,'SIGKILL');}catch{}
 }
};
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
test('D009-026 start_process forwards a safe shell alias and rejects executable paths',async()=>{
 const requestedShell=win?'powershell':'bash';
 const result=await adapter.call('start_process',{
  command:"node -e \"process.stdout.write('SHELL_FORWARD_OK')\"",
  working_directory:cwd,
  timeout_ms:1500,
  shell:requestedShell
 });
 const output=result.content?.map(item=>item.text||'').join('\\n')||'';
 assert.match(output,new RegExp('shell: '+requestedShell,'i'));
 const unsafe=path.join(root,win?'arbitrary-shell.exe':'arbitrary-shell');
 await assert.rejects(
  ()=>adapter.call('start_process',{command:'node -v',working_directory:cwd,timeout_ms:1000,shell:unsafe}),
  error=>error?.code==='UNSUPPORTED_SHELL'
 );
});

test('D009-023 shell_execute timeout retains partial output and reports timeout separately from truncation',async()=>{
 const requestedShell=win?'powershell':'bash';
 const command=win
  ? "Write-Output 'started'; Start-Sleep -Seconds 5"
  : "printf started; exec sleep 5";
 const result=await adapter.call('shell_execute',{command,working_directory:cwd,timeout_ms:1000,shell:requestedShell});
 assert.equal(result.timedOut,true,JSON.stringify(result));
 assert.equal(result.exitCode,124,JSON.stringify(result));
 assert.match(result.stdout,/started/);
 assert.equal(result.stdoutTruncated,false);
 assert.equal(result.stderrTruncated,false);
 assert.equal(result.sourceComplete,false,'timed out output must not claim source completeness');
});


for (const shell of shells) {
 const label = path.basename(shell);
 const shellAlias = win ? (label.toLowerCase().startsWith('cmd') ? 'cmd' : 'powershell') : 'bash';
 test('B2 shell timeout terminates only its wrapper/descendant tree and preserves an unrelated sentinel '+label,{skip:!win && process.platform !== 'linux'},async()=>{
  const pidFile=path.join(cwd,'process-tree-'+shellAlias+'.json');
  const scriptFile=path.join(cwd,'process-tree-'+shellAlias+'.cjs');
  const pidFileLiteral=JSON.stringify(pidFile);
  const script=[
   "const fs=require('node:fs');",
   "const {spawn}=require('node:child_process');",
   "const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});",
   `fs.writeFileSync(${pidFileLiteral},JSON.stringify({parent:process.pid,child:child.pid}));`,
   "setInterval(()=>{},1000);"
  ].join('\n');
  await fs.writeFile(scriptFile,script);
  const sentinel=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});
  let result;
  let pending;
  try{
   assert.ok(sentinel.pid,'sentinel process must start');
   const startedAt=Date.now();
   pending=adapter.call('shell_execute',{
    command:'node "'+path.basename(scriptFile)+'"',
    working_directory:cwd,
    timeout_ms:1000,
    shell:shellAlias
   });
   await waitFor(async()=>{try{await fs.access(pidFile);return true;}catch{return false;}},2500);
   const ids=JSON.parse(await fs.readFile(pidFile,'utf8'));
   result=await pending;
   const elapsedMs=Date.now()-startedAt;
   assert.equal(result.timedOut,true,JSON.stringify(result));
   assert.equal(result.exitCode,124,JSON.stringify(result));
   assert.equal(result.processTreeTerminated,true,JSON.stringify(result));
   assert.equal(result.cleanupStatus,'TERMINATED',JSON.stringify(result));
   assert.equal(result.sourceComplete,false,JSON.stringify(result));
   assert.ok(result.elapsedMs<4000,'reported elapsed time must remain bounded: '+JSON.stringify(result));
   assert.ok(elapsedMs<4000,'shell_execute must return near its 1s deadline plus bounded cleanup, got '+elapsedMs+'ms');
   await waitFor(()=>!isProcessAlive(ids.parent)&&!isProcessAlive(ids.child),2500);
   assert.equal(isProcessAlive(result.shellProcessId),false,'shell wrapper must be gone');
   assert.equal(isProcessAlive(sentinel.pid),true,'unrelated sentinel must remain alive');
  }finally{
   if(!result&&pending){try{result=await pending;}catch{}}
   killTestTree(result?.shellProcessId);
   if(sentinel.exitCode===null&&sentinel.signalCode===null){
    const closed=new Promise(resolve=>sentinel.once('close',resolve));
    sentinel.kill('SIGKILL');
    await closed;
   }
  }
 });
}

if (process.platform === 'linux') {
 test('B2 Linux sends SIGKILL to a SIGTERM-resistant grandchild after the shell wrapper exits',async()=>{
  const pidFile=path.join(cwd,'resistant-grandchild.json');
  const scriptFile=path.join(cwd,'resistant-grandchild.cjs');
  await fs.writeFile(scriptFile,[
   "const fs=require('node:fs');",
   "const {spawn}=require('node:child_process');",
   "const child=spawn(process.execPath,['-e',\"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)\"],{stdio:'ignore'});",
   `fs.writeFileSync(${JSON.stringify(pidFile)},JSON.stringify({parent:process.pid,child:child.pid}));`,
   "setInterval(()=>{},1000);"
  ].join(String.fromCharCode(10)));
  const sentinel=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
  let result;
  let pending;
  try{
   pending=adapter.call('shell_execute',{
    command:'node "'+path.basename(scriptFile)+'"; sleep 60',
    working_directory:cwd,
    timeout_ms:1000,
    shell:'bash'
   });
   await waitFor(async()=>{try{await fs.access(pidFile);return true;}catch{return false;}},2500);
   const ids=JSON.parse(await fs.readFile(pidFile,'utf8'));
   result=await pending;
   assert.equal(result.cleanupStatus,'TERMINATED',JSON.stringify(result));
   assert.equal(result.processTreeTerminated,true,JSON.stringify(result));
   await waitFor(()=>!isProcessAlive(ids.parent)&&!isProcessAlive(ids.child),2500);
   assert.equal(isProcessAlive(sentinel.pid),true,'unrelated sentinel must remain alive');
  }finally{
   if(!result&&pending){try{result=await pending;}catch{}}
   killTestTree(result?.shellProcessId);
   if(sentinel.exitCode===null&&sentinel.signalCode===null){
    const closed=new Promise(resolve=>sentinel.once('close',resolve));
    sentinel.kill('SIGKILL');
    await closed;
   }
  }
 });

 test('B2 Linux falls back to exact process IDs when process-group signals return EPERM',async()=>{
  const pidFile=path.join(cwd,'eperm-fallback.json');
  const scriptFile=path.join(cwd,'eperm-fallback.cjs');
  await fs.writeFile(scriptFile,[
   "const fs=require('node:fs');",
   "const {spawn}=require('node:child_process');",
   "const child=spawn(process.execPath,['-e',\"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)\"],{stdio:'ignore'});",
   `fs.writeFileSync(${JSON.stringify(pidFile)},JSON.stringify({parent:process.pid,child:child.pid}));`,
   "setInterval(()=>{},1000);"
  ].join(String.fromCharCode(10)));
  const sentinel=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
  const originalKill=process.kill;
  let result;
  let pending;
  try{
   pending=adapter.call('shell_execute',{
    command:'node "'+path.basename(scriptFile)+'"; sleep 60',
    working_directory:cwd,
    timeout_ms:1000,
    shell:'bash'
   });
   await waitFor(async()=>{try{await fs.access(pidFile);return true;}catch{return false;}},2500);
   const ids=JSON.parse(await fs.readFile(pidFile,'utf8'));
   process.kill=function(target,signal){
    if(target<0&&(signal==='SIGTERM'||signal==='SIGKILL'))throw Object.assign(new Error('injected group-signal EPERM'),{code:'EPERM'});
    return originalKill.call(process,target,signal);
   };
   result=await pending;
   assert.equal(result.cleanupStatus,'TERMINATED',JSON.stringify(result));
   assert.equal(result.processTreeTerminated,true,JSON.stringify(result));
   assert.match(result.cleanupMethod,/pid-fallback/);
   assert.ok(result.cleanupFallbackPids.includes(ids.parent),JSON.stringify(result));
   assert.ok(result.cleanupFallbackPids.includes(ids.child),JSON.stringify(result));
   await waitFor(()=>!isProcessAlive(ids.parent)&&!isProcessAlive(ids.child),2500);
   assert.equal(isProcessAlive(sentinel.pid),true,'unrelated sentinel must remain alive');
  }finally{
   if(!result&&pending){try{result=await pending;}catch{}}
   process.kill=originalKill;
   killTestTree(result?.shellProcessId);
   if(sentinel.exitCode===null&&sentinel.signalCode===null){
    const closed=new Promise(resolve=>sentinel.once('close',resolve));
    sentinel.kill('SIGKILL');
    await closed;
   }
  }
 });

 test('B2 Linux returns UNKNOWN with process-group recovery ownership if all exact PID signals are denied',async()=>{
  const pidFile=path.join(cwd,'unknown-recovery.json');
  const scriptFile=path.join(cwd,'unknown-recovery.cjs');
  await fs.writeFile(scriptFile,[
   "const fs=require('node:fs');",
   "const {spawn}=require('node:child_process');",
   "const child=spawn(process.execPath,['-e',\"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)\"],{stdio:'ignore'});",
   `fs.writeFileSync(${JSON.stringify(pidFile)},JSON.stringify({parent:process.pid,child:child.pid}));`,
   "setInterval(()=>{},1000);"
  ].join(String.fromCharCode(10)));
  const originalKill=process.kill;
  let result;
  let pending;
  let ids;
  try{
   pending=adapter.call('shell_execute',{
    command:'node "'+path.basename(scriptFile)+'"; sleep 60',
    working_directory:cwd,
    timeout_ms:1000,
    shell:'bash'
   });
   await waitFor(async()=>{try{await fs.access(pidFile);return true;}catch{return false;}},2500);
   ids=JSON.parse(await fs.readFile(pidFile,'utf8'));
   const denied=new Set([ids.parent,ids.child]);
   process.kill=function(target,signal){
    if(signal==='SIGTERM'||signal==='SIGKILL'){
     if(target<0||denied.has(target))throw Object.assign(new Error('injected cleanup EPERM'),{code:'EPERM'});
    }
    return originalKill.call(process,target,signal);
   };
   result=await pending;
   assert.equal(result.cleanupStatus,'UNKNOWN',JSON.stringify(result));
   assert.equal(result.processTreeTerminated,false,JSON.stringify(result));
   assert.equal(result.cleanupPending,true,JSON.stringify(result));
   assert.equal(result.cleanupRecovery.processGroupId,result.shellProcessId,JSON.stringify(result));
   assert.ok(result.cleanupRecovery.remainingProcessIds.includes(ids.parent),JSON.stringify(result));
   assert.ok(result.cleanupRecovery.remainingProcessIds.includes(ids.child),JSON.stringify(result));
  }finally{
   if(!result&&pending){try{result=await pending;}catch{}}
   process.kill=originalKill;
   killTestTree(result?.shellProcessId);
  }
 });
}

test('B2 shell_execute terminates a setsid descendant outside the shell process group', {skip:process.platform !== 'linux'}, async t => {
 const pidFile=path.join(cwd,'adapter-setsid-descendant.json');
 const scriptFile=path.join(cwd,'adapter-setsid-descendant.cjs');
 const script=[
  "const fs=require('node:fs');",
  "const {spawn}=require('node:child_process');",
  "const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});",
  "child.unref();",
  `fs.writeFileSync(${JSON.stringify(pidFile)},JSON.stringify({parent:process.pid,child:child.pid}));`,
  "setInterval(()=>{},1000);"
 ].join(String.fromCharCode(10));
 await fs.writeFile(scriptFile,script);
 const sentinel=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
 let result;
 let pending;
 let ids;
 let childIdentity;
 try{
  pending=adapter.call('shell_execute',{
   command:'node "'+path.basename(scriptFile)+'"; sleep 60',
   working_directory:cwd,
   timeout_ms:1000,
   shell:'bash'
  });
  await waitFor(async()=>{try{await fs.access(pidFile);return true;}catch{return false;}},2500);
  ids=JSON.parse(await fs.readFile(pidFile,'utf8'));
  const stat=await fs.readFile('/proc/'+ids.child+'/stat','utf8');
  const close=stat.lastIndexOf(')');
  const fields=stat.slice(close+2).trim().split(/\s+/);
  childIdentity={pid:ids.child,startTimeTicks:fields[19]};
  result=await pending;
  assert.equal(result.cleanupStatus,'TERMINATED',JSON.stringify(result));
  assert.equal(result.processTreeTerminated,true,JSON.stringify(result));
  assert.equal(result.sourceComplete,false,JSON.stringify(result));
  assert.equal(isProcessAlive(ids.parent),false,'adapter parent must be gone before TERMINATED');
  assert.equal(isProcessAlive(ids.child),false,'adapter setsid child must be gone before TERMINATED');
  assert.ok(result.cleanupFallbackPids.includes(ids.child),JSON.stringify(result));
  assert.equal(isProcessAlive(sentinel.pid),true,'unrelated sentinel must remain alive');
 }finally{
  if(!result&&pending){try{result=await pending;}catch{}}
  killTestTree(result?.shellProcessId);
  if(childIdentity){
   try{
    const stat=await fs.readFile('/proc/'+childIdentity.pid+'/stat','utf8');
    const close=stat.lastIndexOf(')');
    const fields=stat.slice(close+2).trim().split(/\s+/);
    if(fields[19]===childIdentity.startTimeTicks)nativeKill(childIdentity.pid,'SIGKILL');
   }catch{}
  }
  if(sentinel.exitCode===null&&sentinel.signalCode===null){
   const closed=new Promise(resolve=>sentinel.once('close',resolve));
   sentinel.kill('SIGKILL');
   await closed;
  }
 }
});

if (win) {
 for (const injectedTaskkillResult of [null,1]) {
  for (const shell of shells) {
   const label=path.basename(shell);
   const shellAlias=label.toLowerCase().startsWith('cmd')?'cmd':'powershell';
   test('B2 Windows taskkill retry fallback kills child and grandchild after '+(injectedTaskkillResult===null?'timeout':'nonzero exit')+' '+label,async()=>{
    const pidFile=path.join(cwd,'windows-fallback-'+shellAlias+'-'+String(injectedTaskkillResult)+'.json');
    const scriptFile=path.join(cwd,'windows-fallback-'+shellAlias+'-'+String(injectedTaskkillResult)+'.cjs');
    await fs.writeFile(scriptFile,[
     "const fs=require('node:fs');",
     "const {spawn}=require('node:child_process');",
     "const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});",
     `fs.writeFileSync(${JSON.stringify(pidFile)},JSON.stringify({parent:process.pid,child:child.pid}));`,
     "setInterval(()=>{},1000);"
    ].join(String.fromCharCode(10)));
    const fallbackAdapter=new GatewayToolAdapter(undefined,{
     allowedRoots:[root],
     pathValidator:async value=>value,
     processTreeKill:async()=>injectedTaskkillResult
    });
    const sentinel=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});
    let result;
    let pending;
    try{
     const command=shellAlias==='cmd'
      ? 'node "'+path.basename(scriptFile)+'" & timeout /t 60 /nobreak > nul'
      : 'node "'+path.basename(scriptFile)+'"; Start-Sleep -Seconds 60';
     pending=fallbackAdapter.call('shell_execute',{
      command,
      working_directory:cwd,
      timeout_ms:1000,
      shell:shellAlias
     });
     await waitFor(async()=>{try{await fs.access(pidFile);return true;}catch{return false;}},2500);
     const ids=JSON.parse(await fs.readFile(pidFile,'utf8'));
     result=await pending;
     assert.equal(result.cleanupStatus,'TERMINATED',JSON.stringify(result));
     assert.equal(result.processTreeTerminated,true,JSON.stringify(result));
     assert.equal(result.cleanupMethod,'windows-descendant-fallback',JSON.stringify(result));
     assert.ok(result.cleanupFallbackPids.includes(result.shellProcessId),JSON.stringify(result));
     assert.ok(result.cleanupFallbackPids.includes(ids.parent),JSON.stringify(result));
     assert.ok(result.cleanupFallbackPids.includes(ids.child),JSON.stringify(result));
     await waitFor(()=>!isProcessAlive(result.shellProcessId)&&!isProcessAlive(ids.parent)&&!isProcessAlive(ids.child),2500);
     assert.equal(isProcessAlive(sentinel.pid),true,'unrelated sentinel must remain alive');
    }finally{
     if(!result&&pending){try{result=await pending;}catch{}}
     if(result?.shellProcessId)killTestTree(result.shellProcessId);
     if(sentinel.exitCode===null&&sentinel.signalCode===null){
      const closed=new Promise(resolve=>sentinel.once('close',resolve));
      sentinel.kill('SIGKILL');
      await closed;
     }
    }
   });
  }
 }
}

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
