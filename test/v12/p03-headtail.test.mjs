import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const repo=process.env.P03_REPO || path.resolve(import.meta.dirname,'../..');
const root=await fs.mkdtemp(path.join(os.tmpdir(),'p03-headtail-'));
Object.assign(process.env,{HOME:root,USERPROFILE:root,APPDATA:root,LOCALAPPDATA:root,MCP_DEVICE_CONFIG_DIR:path.join(root,'config'),MCP_DEVICE_REMOTE:'true'});
const imp=rel=>import(pathToFileURL(path.join(repo,rel)).href);
const {GatewayToolAdapter}=await imp('dist/device/gateway-tool-adapter.js');
const {TextFileHandler}=await imp('dist/utils/files/text.js');
const adapter=new GatewayToolAdapter(undefined,{allowedRoots:[root],pathValidator:async v=>v});
const file=path.join(root,'lines.txt');
const lines=Array.from({length:300},(_,i)=>i===297?'日本🙂':'line-'+String(i+1).padStart(3,'0'));
await fs.writeFile(file,lines.join('\r\n')+'\r\n','utf8');
const textOf=r=>r?.content?.filter(x=>x.type==='text').map(x=>x.text).join('\n')??'';
const body=t=>{const i=t.indexOf('\n\n');return i>=0?t.slice(i+2):t};
async function expectReject(args){
 let ok=false;
 try{const r=await adapter.call('read_text_file',{path:file,...args});ok=Boolean(r?.isError);if(!ok)assert.fail('expected rejection: '+JSON.stringify(r).slice(0,400));}
 catch(e){ok=true;assert.match(String(e?.message||e),/invalid|conflict|head|tail|integer/i);}
 assert(ok);
}
test.after(async()=>fs.rm(root,{recursive:true,force:true,maxRetries:6,retryDelay:50}));

test('R28 head0/tail0 are explicit empty reads',async()=>{
 for(const args of [{head:0},{tail:0}]){
  const t=textOf(await adapter.call('read_text_file',{path:file,...args}));
  assert.equal(body(t),'',t.slice(0,300));
 }
});
test('R29 huge tail is bounded by actual file, without semantic truncation',async()=>{
 const t=textOf(await adapter.call('read_text_file',{path:file,tail:100_000_000}));
 const b=body(t);
 assert.equal(b.split('\n').length,300);
 assert.match(b,/^line-001\r?$/m);assert.match(b,/日本🙂/);assert.match(b,/line-300$/m);
});
test('R30 head/tail and offset conflicts + invalid integers are denied',async()=>{
 for(const args of [{offset:0,head:2},{offset:0,tail:2},{head:1,tail:1},{head:-1},{tail:1.5}]) await expectReject(args);
});
test('R31 CRLF/trailing-LF and reverse UTF8 boundary are exact',async()=>{
 const head=body(textOf(await adapter.call('read_text_file',{path:file,head:2})));
 assert.equal(head,'line-001\nline-002');
 const tail=body(textOf(await adapter.call('read_text_file',{path:file,tail:3})));
 assert.equal(tail,'日本🙂\nline-299\nline-300');
 const big=path.join(root,'big.txt');
 const line1='A'.repeat(1000)+'日'+'B'.repeat(8184);
 const tailBytes=Buffer.from(line1+'\nLAST\n','utf8');
 const target=11*1024*1024;
 const prefix=Buffer.alloc(target-tailBytes.length-1,0x41);
 await fs.writeFile(big,Buffer.concat([prefix,Buffer.from('\n'),tailBytes]));
 const handler=new TextFileHandler();
 const r=await handler.read(big,{offset:-2,length:2,includeStatusMessage:false});
 const actual=String(r.content),expected=line1+'\nLAST';
 assert.equal(actual.includes('\uFFFD'),false,'reverse read introduced UTF8 replacement');
 assert.equal(Buffer.from(actual).toString('hex').slice(-64),Buffer.from(expected).toString('hex').slice(-64));
 assert.equal(actual.length,expected.length);
});
