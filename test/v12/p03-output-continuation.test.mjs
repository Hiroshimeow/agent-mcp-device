import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const repo=process.env.P03_REPO || path.resolve(import.meta.dirname,'../..');
const root=await fs.mkdtemp(path.join(os.tmpdir(),'p03-output-'));
const home=path.join(root,'home'),cwd=path.join(root,'cwd space');
await fs.mkdir(home,{recursive:true});await fs.mkdir(cwd,{recursive:true});
Object.assign(process.env,{HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,MCP_DEVICE_CONFIG_DIR:path.join(home,'config'),MCP_DEVICE_REMOTE:'true',DO_NOT_TRACK:'1',XDG_CONFIG_HOME:home,XDG_DATA_HOME:home,XDG_CACHE_HOME:home});
const imp=rel=>import(pathToFileURL(path.join(repo,rel)).href);
const {configManager}=await imp('dist/config-manager.js');
const {GatewayToolAdapter}=await imp('dist/device/gateway-tool-adapter.js');
const shell=process.platform==='win32'
 ? path.join(process.env.SystemRoot||'C:\\Windows','System32','cmd.exe')
 : '/bin/bash';
await configManager.updateConfig({allowedDirectories:[root],defaultShell:shell,blockedCommands:[],telemetryEnabled:false,fileReadLineLimit:10000});
const adapter=new GatewayToolAdapter(undefined,{allowedRoots:[root],pathValidator:async v=>v,context:{deviceId:'fixture-device',stateRoot:home}});
const foreign=new GatewayToolAdapter(undefined,{allowedRoots:[root],pathValidator:async v=>v,context:{deviceId:'fixture-device',stateRoot:home}});
const payload='A'.repeat(100*1024);
const file=path.join(cwd,'payload.txt');await fs.writeFile(file,payload);
await fs.writeFile(path.join(cwd,'emit.cjs'),"const fs=require('node:fs');const b=fs.readFileSync(process.argv[2]);if(process.argv[4]){let n=0;try{n=Number(fs.readFileSync(process.argv[4],'utf8'))||0}catch{}fs.writeFileSync(process.argv[4],String(n+1))}setTimeout(()=>process.stdout.write(b),Number(process.argv[3]||0));");
const command='node emit.cjs payload.txt 0 shell-count.txt';
const textOf=r=>r?.content?.filter(x=>x.type==='text').map(x=>x.text).join('\n')??'';
const maxSerialized=49152;

async function collect(tool,args,{maxPages=32}={}){
 const pages=[];let response=await adapter.call(tool,args);
 for(let i=0;i<maxPages;i++){
  pages.push(response);
  assert(Buffer.byteLength(JSON.stringify(response),'utf8')<=maxSerialized,tool+' page exceeds safe envelope');
  const meta=response?._meta?.output;
  if(!meta?.partial){assert.equal(meta?.complete??true,true);return pages;}
  assert.equal(typeof meta.next_cursor,'string');
  const follow={...args,cursor:meta.next_cursor};
  if(tool==='read_process_output') delete follow.offset;
  response=await adapter.call(tool,follow);
 }
 assert.fail(tool+' continuation did not complete');
}
function contentText(pages){return pages.map(textOf).join('');}
function fieldText(pages,name){return pages.map(p=>typeof p?.[name]==='string'?p[name]:'').join('');}

test.after(async()=>fs.rm(root,{recursive:true,force:true,maxRetries:8,retryDelay:50}));

test('output pages stay within envelope and reconstruct read_text_file exactly',async()=>{
 const pages=await collect('read_text_file',{path:file,offset:0,length:1});
 assert(pages.length>1);
 const text=contentText(pages),marker='\n\n';
 const body=text.slice(text.indexOf(marker)+marker.length);
 assert.equal(body,payload);
 assert.equal((text.match(/\[Reading/g)||[]).length,1);
});

test('shell_execute stdout reconstructs once without hidden truncation',async()=>{
 await fs.rm(path.join(cwd,'shell-count.txt'),{force:true});
 const pages=await collect('shell_execute',{command,working_directory:cwd,timeout_ms:3000});
 assert(pages.length>1);assert.equal(fieldText(pages,'stdout'),payload);assert.equal(fieldText(pages,'stderr'),'');
 assert.equal(pages.at(-1)._meta.output.complete,true);
 assert.equal(await fs.readFile(path.join(cwd,'shell-count.txt'),'utf8'),'1','continuation must not replay shell_execute');
});

test('R14 continuation cursor is single-use and foreign adapter cannot consume it',async()=>{
 const first=await adapter.call('shell_execute',{command,working_directory:cwd,timeout_ms:3000});
 const cursor=first._meta?.output?.next_cursor;assert.equal(typeof cursor,'string');
 await assert.rejects(()=>foreign.call('shell_execute',{cursor}),e=>e?.code==='OUTPUT_CURSOR_INVALID'||e?.code==='OUTPUT_CURSOR_FOREIGN');
 const second=await adapter.call('shell_execute',{cursor});assert(second);
 await assert.rejects(()=>adapter.call('shell_execute',{cursor}),e=>e?.code==='OUTPUT_CURSOR_INVALID');
});

test('R11/R12 retained process output is bounded and continuation reconstructs exact bytes',async()=>{
 const started=await adapter.call('start_process',{command:'node emit.cjs payload.txt 250',working_directory:cwd,timeout_ms:50});
 const sid=started.session_id;assert.match(String(sid),/^[1-9]\d*$/);
 await new Promise(r=>setTimeout(r,450));
 const pages=await collect('read_process_output',{session_id:sid,offset:0,length:10000});
 assert(pages.length>1);
 const text=contentText(pages);
 assert.equal((text.match(/A{102400}/g)||[]).length,1);
});

test('R13/R15 explicit absolute reread remains repeatable; legacy offset0 and negative tail remain line-based',async()=>{
 const lines=path.join(cwd,'lines.cjs');await fs.writeFile(lines,"process.stdout.write('A\\nB\\nC\\n')");
 const started=await adapter.call('start_process',{command:'node lines.cjs',working_directory:cwd,timeout_ms:1000});
 const sid=started.session_id;assert.match(String(sid),/^[1-9]\d*$/);
 await new Promise(r=>setTimeout(r,100));
 const abs1=textOf(await adapter.call('read_process_output',{session_id:sid,offset:1,length:1}));
 const abs2=textOf(await adapter.call('read_process_output',{session_id:sid,offset:1,length:1}));
 assert.equal(abs1,abs2);assert.match(abs1,/\n\nB(?:\n|$)/);
 const legacy=textOf(await adapter.call('read_process_output',{session_id:sid,offset:0,length:2}));
 assert.match(legacy,/A\nB/);
 const tail=textOf(await adapter.call('read_process_output',{session_id:sid,offset:-2,length:2}));
 // Frozen baseline line indexing counts the trailing empty line from A LF B LF C LF.
 assert.match(tail,/\n\nC\n\n/);
 assert.doesNotMatch(tail,/B\nC/);
});

test('R16 retained stdout/stderr are independently readable and stream cursor cannot cross streams',async()=>{
 const streamScript=path.join(cwd,'streams.cjs');
 await fs.writeFile(streamScript,"process.stdout.write('S'.repeat(100*1024));process.stderr.write('E'.repeat(100*1024));");
 const started=await adapter.call('start_process',{command:'node streams.cjs',working_directory:cwd,timeout_ms:1000});
 const sid=started.session_id;assert.match(String(sid),/^[1-9]\d*$/);
 await new Promise(r=>setTimeout(r,150));
 const stdoutPages=await collect('read_process_output',{session_id:sid,stream:'stdout',offset:0,length:10000});
 const stderrPages=await collect('read_process_output',{session_id:sid,stream:'stderr',offset:0,length:10000});
 assert.match(contentText(stdoutPages),/S{102400}/);
 assert.doesNotMatch(contentText(stdoutPages),/E{1024}/);
 assert.match(contentText(stderrPages),/E{102400}/);
 assert.doesNotMatch(contentText(stderrPages),/S{1024}/);

 const again=await adapter.call('start_process',{command:'node streams.cjs',working_directory:cwd,timeout_ms:1000});
 const sid2=again.session_id;await new Promise(r=>setTimeout(r,150));
 const first=await adapter.call('read_process_output',{session_id:sid2,stream:'stdout',offset:0,length:10000});
 const cursor=first._meta?.output?.next_cursor;assert.equal(typeof cursor,'string');
 await assert.rejects(
   ()=>adapter.call('read_process_output',{session_id:sid2,stream:'stderr',cursor}),
   e=>e?.code==='OUTPUT_CURSOR_FOREIGN'||e?.code==='OUTPUT_CURSOR_INVALID'
 );
});

test('cursor plus explicit legacy offset=0 is rejected before continuation consumption',async()=>{
 const first=await adapter.call('shell_execute',{command,working_directory:cwd,timeout_ms:3000});
 const cursor=first._meta.output.next_cursor;assert(cursor);
 await assert.rejects(()=>adapter.call('read_process_output',{cursor,offset:0}),e=>e?.code==='OUTPUT_CURSOR_CONFLICT');
});

test('R32 trusted principal/session binding prevents cross-context continuation',async()=>{
 const first=await adapter.call('shell_execute',{command,working_directory:cwd,timeout_ms:3000,__mcp_continuation_binding:'principal-a-session-1'});
 const cursor=first._meta.output.next_cursor;assert(cursor);
 await assert.rejects(
   ()=>adapter.call('shell_execute',{cursor,__mcp_continuation_binding:'principal-b-session-1'}),
   e=>e?.code==='OUTPUT_CURSOR_FOREIGN'
 );
 const second=await adapter.call('shell_execute',{cursor,__mcp_continuation_binding:'principal-a-session-1'});
 assert(second);
});

const shellOutputScript = path.join(cwd,'emit-file.cjs');
await fs.writeFile(shellOutputScript,"const fs=require('node:fs');const b=fs.readFileSync(process.argv[2]);process.stdout.write(b);");
const twoMiB = 2 * 1024 * 1024;
const continuationCap = 16 * 1024 * 1024;
await fs.writeFile(path.join(cwd,'two-megabytes.bin'),Buffer.alloc(twoMiB,0x58));
await fs.writeFile(path.join(cwd,'over-cap.bin'),Buffer.alloc(continuationCap + 128 * 1024,0x59));

test('D009-023 shell_execute streams and reconstructs exact output beyond 1 MiB',async()=>{
 const expected=await fs.readFile(path.join(cwd,'two-megabytes.bin'));
 const pages=await collect('shell_execute',{command:'node emit-file.cjs two-megabytes.bin',working_directory:cwd,timeout_ms:30000},{maxPages:256});
 assert.equal(fieldText(pages,'stdout'),expected.toString('utf8'));
 assert.equal(fieldText(pages,'stderr'),'');
 assert.equal(pages[0].stdoutBytes,twoMiB);
 assert.equal(pages[0].stdoutCapturedBytes,twoMiB);
 assert.equal(pages[0].stdoutTruncated,false);
 assert.equal(pages.at(-1)._meta.output.complete,true);
 assert.equal(pages.at(-1)._meta.output.source_complete,true);
});

test('D009-023 shell_execute drains output beyond the continuation cap and reports source truncation',async()=>{
 const response=await adapter.call('shell_execute',{command:'node emit-file.cjs over-cap.bin',working_directory:cwd,timeout_ms:30000});
 const firstMeta=response._meta.output;
 assert.equal(response.stdoutBytes,continuationCap + 128 * 1024);
 assert.equal(response.stdoutCapturedBytes,continuationCap);
 assert.equal(response.stdoutTruncated,true);
 assert.equal(response.stderrTruncated,false);
 assert.equal(firstMeta.source_complete,false);
 assert.equal(firstMeta.partial,true);
 assert.equal(typeof firstMeta.next_cursor,'string');
});

test('D009-023 shell_execute captures concurrent stdout and stderr independently',async()=>{
 const script=path.join(cwd,'concurrent-streams.cjs');
 await fs.writeFile(script,"process.stdout.write(Buffer.alloc(512*1024,0x53));process.stderr.write(Buffer.alloc(384*1024,0x45));");
 const pages=await collect('shell_execute',{command:'node concurrent-streams.cjs',working_directory:cwd,timeout_ms:10000},{maxPages:128});
 assert.equal(fieldText(pages,'stdout'),'S'.repeat(512*1024));
 assert.equal(fieldText(pages,'stderr'),'E'.repeat(384*1024));
 assert.equal(pages[0].stdoutBytes,512*1024);
 assert.equal(pages[0].stderrBytes,384*1024);
 assert.equal(pages[0].stdoutTruncated,false);
 assert.equal(pages[0].stderrTruncated,false);
 assert.equal(pages.at(-1)._meta.output.source_complete,true);
});
