import type { KnowledgeCard, KnowledgeMatch } from './types.js';

// Query grammar contributes no evidence. A bounded lexical stage supplies candidates;
// the coverage floor prevents generic shared words from masquerading as an answer.
const STOP=new Set(('a an the and or of to for from in on at by with without after before while during as than '+
  'is are was were be been being do does did can could should would will may might must have has had '+
  'i my we our you your it its this that these those how why what which when where who '+
  'not just only also although but if then so need needed necessary another about '+
  'la cua va hay cho tu trong tren tai voi sau truoc khi nhu thi toi chung ban mot nhung cac nay do '+
  'can phai nen lam sao gi tai sao de khong').split(/\s+/));
const normalized=(value:string)=>value.normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase();
const words=(value:string)=>{
  const valueNormalized=normalized(value)
    .replace(/([a-z0-9_])([^\x00-\x7f])/g,'$1 $2')
    .replace(/([^\x00-\x7f])([a-z0-9_])/g,'$1 $2');
  return valueNormalized.match(/[\p{L}\p{N}_]+/gu)??[];
};
const identifiers=(value:string)=>[...new Set(normalized(value).match(/[a-z0-9]+(?:[-./:_\\][a-z0-9]+)+/g)??[])];
const negatedIdentifiers=(query:string)=>new Set(
  [...normalized(query).matchAll(/\b(?:not|except|without)\s+([a-z0-9]+(?:[-./:_\\][a-z0-9]+)+)/g)].map(x=>x[1])
);
export function queryTerms(query:string):string[] {
  const raw=[...new Set(words(query))],meaningful=raw.filter(term=>!STOP.has(term));
  const base=meaningful.length?meaningful:raw;
  const cjk=[...normalized(query).matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]{2,}/gu)]
    .flatMap(match=>Array.from(match[0]).slice(0,-1).map((_,i)=>Array.from(match[0]).slice(i,i+2).join('')));
  return [...new Set([...base,...cjk])];
}
function stem(term:string):string {
  if(term.length<5||term.includes('_'))return term;
  if(term.endsWith('ies'))return term.slice(0,-3)+'y';
  if(term.endsWith('ing')&&term.length>6)return term.slice(0,-3);
  if(term.endsWith('ed')&&term.length>5)return term.slice(0,-2);
  if(term.endsWith('s')&&!term.endsWith('ss'))return term.slice(0,-1);
  return term;
}
export function rankCandidates(cards:KnowledgeCard[],query:string,limit:number):KnowledgeCard[] {
  const terms=[...new Set(queryTerms(query).map(stem))];
  if(!terms.length)return [];
  const excluded=negatedIdentifiers(query),positive=identifiers(query).filter(id=>!excluded.has(id));
  let rows=cards.map(card=>({
    card,
    terms:new Set(queryTerms(card.summary+' '+card.body).map(stem)),
    summary:new Set(queryTerms(card.summary).map(stem)),
    summaryText:normalized(card.summary),
    identifiers:new Set(identifiers(card.summary+' '+card.body))
  }));
  if(positive.length){
    rows=rows.filter(row=>positive.some(id=>row.identifiers.has(id))&&![...excluded].some(id=>row.identifiers.has(id)));
    if(!rows.length)return [];
  }
  const frequencies=new Map(terms.map(term=>[term,rows.filter(row=>row.terms.has(term)).length]));
  // Long cross-language queries may have only one shared lexical anchor. Admit that
  // anchor only when it is in the card summary and rare in the bounded candidate set.
  const minimum=terms.length>=3?2:1;
  const ranked=rows.map(row=>{
    const matched=terms.filter(term=>row.terms.has(term));
    const information=matched.reduce((score,term)=>score+Math.log(1+(rows.length+1)/((frequencies.get(term)??0)+1)),0);
    const exactSummary=terms.some(term=>row.summaryText===term);
    const summaryAnchor=matched.length===1&&matched[0].length>=4&&row.summary.has(matched[0])&&
      ((frequencies.get(matched[0])??0)<=2||exactSummary);
    return {...row,matches:matched.length,score:information*(.5+matched.length/terms.length),summaryAnchor,exactSummary};
  }).filter(row=>row.matches>=minimum||row.summaryAnchor)
    .sort((a,b)=>Number(b.exactSummary)-Number(a.exactSummary)||b.score-a.score||
      statusRank(a.card)-statusRank(b.card)||a.card.id.localeCompare(b.card.id));
  // Two equally supported live cards asserting the same exact identifier are a conflict,
  // not permission to pick one by lexical id order.
  if(positive.length&&ranked.length>1&&Math.abs(ranked[0].score-ranked[1].score)<1e-12&&
    positive.some(id=>ranked[0].identifiers.has(id)&&ranked[1].identifiers.has(id)))return [];
  return ranked.slice(0,limit).map(row=>row.card);
}

function previousCodePoint(value:string,index:number):number {
  if(index<=0)return 0;
  const next=index-1;
  return next>0&&/[\uDC00-\uDFFF]/.test(value[next])&&/[\uD800-\uDBFF]/.test(value[next-1])?next-1:next;
}
function nextCodePoint(value:string,index:number):number {
  if(index>=value.length)return value.length;
  return index+(/[\uD800-\uDBFF]/.test(value[index])&&/[\uDC00-\uDFFF]/.test(value[index+1]??'')?2:1);
}
function boundedAround(value:string,start:number,end:number,anchorStart:number,anchorEnd:number,maxBytes:number):[number,number] {
  if(Buffer.byteLength(value.slice(start,end),'utf8')<=maxBytes)return [start,end];
  let left=anchorStart,right=anchorStart;
  while(right<anchorEnd){
    const next=nextCodePoint(value,right);
    if(Buffer.byteLength(value.slice(left,next),'utf8')>maxBytes)break;
    right=next;
  }
  if(right===left){
    const next=nextCodePoint(value,left);
    return [left,Math.min(next,value.length)];
  }
  if(right<anchorEnd)return [left,right];
  while(left>start||right<end){
    let changed=false;
    if(right<end){
      const next=nextCodePoint(value,right);
      if(Buffer.byteLength(value.slice(left,next),'utf8')<=maxBytes){right=next;changed=true;}
    }
    if(left>start){
      const prev=previousCodePoint(value,left);
      if(Buffer.byteLength(value.slice(prev,right),'utf8')<=maxBytes){left=prev;changed=true;}
    }
    if(!changed)break;
  }
  return [left,right];
}
interface NormalizedRawView { text:string;starts:number[];ends:number[] }
function normalizedRawView(value:string):NormalizedRawView {
  let text='';const starts:number[]=[],ends:number[]=[];
  for(let start=0;start<value.length;){
    let end=nextCodePoint(value,start);
    while(end<value.length&&/\p{M}/u.test(value.slice(end,nextCodePoint(value,end))))end=nextCodePoint(value,end);
    const part=normalized(value.slice(start,end));
    for(let i=0;i<part.length;i++){starts.push(start);ends.push(end);}
    text+=part;start=end;
  }
  return {text,starts,ends};
}
export function matchedSnippet(card:KnowledgeCard,query:string,maxBytes=512):KnowledgeMatch|undefined {
  if(!Number.isSafeInteger(maxBytes)||maxBytes<32)return undefined;
  const body=card.body,view=normalizedRawView(body);
  const excluded=negatedIdentifiers(query);
  const exact=identifiers(query).filter(id=>!excluded.has(id));
  const anchors=(exact.length?exact:queryTerms(query).map(stem)).filter(term=>term.length>=2);
  let best:{start:number;end:number;anchorStart:number;anchorEnd:number;score:number}|undefined;
  for(const anchor of anchors){
    let from=0;
    while(from<view.text.length){
      const at=view.text.indexOf(anchor,from);
      if(at<0)break;
      const rawAnchorStart=view.starts[at],rawAnchorEnd=view.ends[at+anchor.length-1];
      if(rawAnchorStart===undefined||rawAnchorEnd===undefined)break;
      const before=body.slice(0,rawAnchorStart),after=body.slice(rawAnchorEnd);
      const leftMatch=[...before.matchAll(/[.!?\n。！？]/gu)].at(-1);
      const start=leftMatch?(leftMatch.index??0)+leftMatch[0].length:0;
      const rightMatch=after.match(/[.!?\n。！？]/u);
      const end=rightMatch?rawAnchorEnd+(rightMatch.index??0)+rightMatch[0].length:body.length;
      const sentence=normalized(body.slice(start,end));
      const score=anchors.reduce((n,term)=>n+(sentence.includes(term)?1:0),0)+(exact.includes(anchor)?100:0);
      if(!best||score>best.score||(score===best.score&&end-start<best.end-best.start))
        best={start,end,anchorStart:rawAnchorStart,anchorEnd:rawAnchorEnd,score};
      from=at+Math.max(1,anchor.length);
    }
  }
  if(!best)return undefined;
  const [start,end]=boundedAround(body,best.start,best.end,best.anchorStart,best.anchorEnd,maxBytes);
  const text=body.slice(start,end);
  return {text,spanUtf8:[Buffer.byteLength(body.slice(0,start),'utf8'),Buffer.byteLength(body.slice(0,end),'utf8')]};
}

function statusRank(card:KnowledgeCard):number {return card.status==='validated'?0:card.status==='observed'?1:2;}
