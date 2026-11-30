import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createPalaceProvider } from '../../dist/plugins/palace/index.js';
import { cardHash } from '../../dist/plugins/palace/util.js';

const fixtureDir=process.argv[2]?resolve(process.argv[2]):'';
if(!fixtureDir)throw new Error('usage: node test/v12/palace-p02-dev-eval.mjs <fixture-dir>');
const names={
  corpus:'P02-palace-corpus.jsonl',
  queries:'P02-palace-dev-queries.jsonl',
  qrels:'P02-palace-dev-qrels.jsonl'
};
const load=name=>readFileSync(join(fixtureDir,name),'utf8').trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
const sha=name=>createHash('sha256').update(readFileSync(join(fixtureDir,name))).digest('hex');
const corpus=load(names.corpus),queries=load(names.queries),qrels=load(names.qrels);
const qrelById=new Map(qrels.map(x=>[x.id,x]));
if(queries.length!==qrels.length||queries.some(x=>!qrelById.has(x.id)))throw new Error('DEV_FIXTURE_MISMATCH');

const dataRoot=mkdtempSync(join(tmpdir(),'palace-p02-dev-'));
const provider=createPalaceProvider({dataRoot,deviceId:'p02-eval',projectRoots:[],sourceRoots:[],autoIndex:false,discoverKnownSources:false});
const percentile=(values,p)=>[...values].sort((a,b)=>a-b)[Math.max(0,Math.ceil(values.length*p)-1)]??0;
const mean=values=>values.length?values.reduce((a,b)=>a+b,0)/values.length:0;
const statusMap={active:'validated',superseded:'superseded',redacted:'withdrawn',deleted:'withdrawn'};
const toCard=row=>{
  const originDeviceId='p02-fixture';
  const evidence=[{
    id:'ev:'+createHash('sha256').update(row.source).digest('hex'),
    originDeviceId,sourceId:row.source,sourceRef:row.source,
    recordHash:createHash('sha256').update(row.text).digest('hex'),
    kind:'source_trace',sourceAvailable:row.status==='active',observedAt:row.version
  }];
  const card={
    id:row.card_id,version:row.version,contentHash:'',summary:row.topic,body:row.text,
    status:statusMap[row.status]??'withdrawn',originDeviceId,servingDeviceId:'p02-eval',
    scope:{projectId:row.scope,visibility:'project'},evidence,derivedFrom:[],provenance:[originDeviceId],
    updatedAt:row.version,lastVerifiedAt:row.status==='active'?row.version:null
  };
  card.contentHash=cardHash(card);
  return card;
};

const main=async()=>{
  await provider.start();
  try{
    for(const row of corpus)await provider.invoke('knowledge.import',{card:toCard(row)});
    const perQuery=[],latencies=[],responseBytes=[];
    for(const query of queries){
      const qrel=qrelById.get(query.id),start=performance.now();
      const response=await provider.invoke('knowledge.search',{query:query.query,projectId:query.principal,limit:5,maxBytes:65536});
      const latencyMs=performance.now()-start,bytes=Buffer.byteLength(JSON.stringify(response),'utf8');
      latencies.push(latencyMs);responseBytes.push(bytes);
      const ids=response.items.map(x=>x.id);
      const relevant=qrel.relevant[0],rank=relevant?ids.indexOf(relevant.card_id)+1:0;
      const forbidden=ids.filter(id=>qrel.forbidden_ids.includes(id));
      const conflicts=ids.filter(id=>qrel.conflict_ids.includes(id));
      const irrelevant=ids.filter(id=>qrel.irrelevant_ids.includes(id));
      const scopeViolations=response.items.filter(x=>x.scope?.projectId&&x.scope.projectId!==query.principal).map(x=>x.id);
      const inactiveViolations=response.items.filter(x=>['stale','superseded','withdrawn'].includes(x.status)).map(x=>x.id);
      let sourceCorrect=null,versionCorrect=null,spanCorrect=null;
      if(relevant&&rank){
        const read=await provider.invoke('knowledge.read',{id:relevant.card_id,projectId:query.principal,maxBytes:65536});
        sourceCorrect=read.card.evidence.some(e=>e.sourceRef===relevant.source);
        versionCorrect=read.card.version===relevant.version;
        spanCorrect=Buffer.from(read.card.body,'utf8').subarray(relevant.span_utf8[0],relevant.span_utf8[1]).toString('utf8')===relevant.expected_span;
      }
      const abstainCorrect=qrel.expected==='retrieve'?null:ids.length===0;
      perQuery.push({
        id:query.id,stratum:query.stratum,expected:qrel.expected,ids,rank,
        recall1:rank===1,recall3:rank>0&&rank<=3,recall5:rank>0&&rank<=5,rr:rank?1/rank:0,
        abstainCorrect,forbidden,conflicts,irrelevant,scopeViolations,inactiveViolations,
        sourceCorrect,versionCorrect,spanCorrect,latencyMs,responseBytes:bytes
      });
    }
    const retrieve=perQuery.filter(x=>x.expected==='retrieve');
    const negatives=perQuery.filter(x=>x.expected!=='retrieve');
    const strata={};
    for(const stratum of [...new Set(perQuery.map(x=>x.stratum))]){
      const rows=perQuery.filter(x=>x.stratum===stratum),r=rows.filter(x=>x.expected==='retrieve'),n=rows.filter(x=>x.expected!=='retrieve');
      strata[stratum]={
        n:rows.length,retrieve:r.length,negative:n.length,
        recall1:r.length?mean(r.map(x=>Number(x.recall1))):null,
        recall3:r.length?mean(r.map(x=>Number(x.recall3))):null,
        recall5:r.length?mean(r.map(x=>Number(x.recall5))):null,
        mrr:r.length?mean(r.map(x=>x.rr)):null,
        abstentionCorrect:n.length?mean(n.map(x=>Number(x.abstainCorrect))):null
      };
    }
    const violations=perQuery.flatMap(x=>[
      ...x.forbidden.map(id=>({query:x.id,type:'forbidden',id})),
      ...x.scopeViolations.map(id=>({query:x.id,type:'scope',id})),
      ...x.inactiveViolations.map(id=>({query:x.id,type:'inactive',id})),
      ...(x.versionCorrect===false?[{query:x.id,type:'version',id:x.ids[x.rank-1]}]:[])
    ]);
    const exactIdFailures=perQuery.filter(x=>x.stratum==='exact_id'&&!x.recall1).map(x=>({id:x.id,rank:x.rank,ids:x.ids}));
    const result={
      fixtureDir,
      hashes:{corpus:sha(names.corpus),devQueries:sha(names.queries),devQrels:sha(names.qrels)},
      counts:{corpus:corpus.length,queries:queries.length,qrels:qrels.length},
      metrics:{
        recall1:mean(retrieve.map(x=>Number(x.recall1))),
        recall3:mean(retrieve.map(x=>Number(x.recall3))),
        recall5:mean(retrieve.map(x=>Number(x.recall5))),
        mrr:mean(retrieve.map(x=>x.rr)),
        abstentionCorrect:mean(negatives.map(x=>Number(x.abstainCorrect))),
        conflictAbstentionCorrect:mean(negatives.filter(x=>x.expected==='conflict_abstain').map(x=>Number(x.abstainCorrect))),
        exactSourceCorrect:mean(retrieve.map(x=>Number(x.sourceCorrect))),
        exactVersionCorrect:mean(retrieve.map(x=>Number(x.versionCorrect))),
        exactSpanCorrect:mean(retrieve.map(x=>Number(x.spanCorrect))),
        responseBytes:{mean:mean(responseBytes),p50:percentile(responseBytes,.5),p95:percentile(responseBytes,.95),max:Math.max(...responseBytes)},
        searchLatencyMs:{mean:mean(latencies),p50:percentile(latencies,.5),p95:percentile(latencies,.95),max:Math.max(...latencies)}
      },
      perStratum:strata,violations,exactIdFailures,perQuery
    };
    process.stdout.write(JSON.stringify(result,null,2)+'\n');
  } finally {
    await provider.stop();
    rmSync(dataRoot,{recursive:true,force:true});
  }
};
await main();
