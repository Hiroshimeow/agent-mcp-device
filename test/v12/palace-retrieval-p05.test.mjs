import test from 'node:test';
import assert from 'node:assert/strict';
import { matchedSnippet, rankCandidates } from '../../dist/plugins/palace/retrieval.js';

const card=(id,summary,body)=>({id,summary,body,status:'validated'});

test('exact identifier prefers the exact token and excludes a negated shadow identifier',()=>{
  const rows=rankCandidates([
    card('C21-decoy','Umber','Umber shadow references UMB-08-shadow only.'),
    card('C21-current','Umber','Umber (UMB-08): approved current setting.')
  ],'Find the current approved setting referenced by UMB-08, not UMB-08-shadow.',5);
  assert.deepEqual(rows.map(x=>x.id),['C21-current']);
});

test('missing authorized exact identifier abstains instead of matching generic quarantine words',()=>{
  const rows=rankCandidates([
    card('C04-conflict-a','Dahlia quarantine ledger','Dahlia quarantine ledger HX-04-Z: conflicting value LEFT.'),
    card('C09-conflict-a','Indigo quarantine ledger','Indigo quarantine ledger HX-09-Z: conflicting value LEFT.'),
    card('C21-current','Umber','Umber approved current setting.')
  ],'What is the authoritative value in Umber quarantine ledger (HX-21-Z)?',5);
  assert.deepEqual(rows,[]);
});

test('equally supported active cards for one exact identifier conflict-abstain',()=>{
  const rows=rankCandidates([
    card('C24-conflict-a','Yarrow quarantine ledger','Yarrow quarantine ledger HX-24-Z: conflicting unresolved value LEFT.'),
    card('C24-conflict-b','Yarrow quarantine ledger','Yarrow quarantine ledger HX-24-Z: conflicting unresolved value RIGHT.')
  ],'What is the authoritative value in Yarrow quarantine ledger (HX-24-Z)?',5);
  assert.deepEqual(rows,[]);
});

test('a long cross-language query may use one rare summary anchor',()=>{
  const rows=rankCandidates([
    card('C22-current','Violet','Violet (VLT-39): the test runner exit code is 23 for invalid fixture.'),
    card('C22-decoy','Violet auxiliary notes','Violet shadow diagnostics only.')
  ],'Violet trả mã thoát nào khi dữ liệu thử không hợp lệ?',5);
  assert.equal(rows[0]?.id,'C22-current');
});

test('exact topic summary outranks same-topic quarantine and shadow notes',()=>{
  const rows=rankCandidates([
    card('C24-conflict-a','Yarrow quarantine ledger','Yarrow quarantine ledger HX-24-Z: conflicting LEFT.'),
    card('C24-conflict-b','Yarrow quarantine ledger','Yarrow quarantine ledger HX-24-Z: conflicting RIGHT.'),
    card('C24-current','Yarrow','Yarrow (YRW-16): the lease duration is 47 minutes.'),
    card('C24-decoy','Yarrow auxiliary notes','Yarrow shadow diagnostics only.')
  ],'Yarrowのリース有効期間は何分？',5);
  assert.equal(rows[0]?.id,'C24-current');
});

test('exact topic summary is sufficient for a cross-language paraphrase with no shared detail terms',()=>{
  const rows=rankCandidates([
    card('C24-conflict-a','Yarrow quarantine ledger','Yarrow quarantine ledger HX-24-Z: conflicting LEFT.'),
    card('C24-current','Yarrow','Yarrow (YRW-16): the lease duration is 47 minutes.'),
    card('C24-decoy','Yarrow auxiliary notes','Yarrow shadow diagnostics only.')
  ],'Yarrow permission expires after how much time?',5);
  assert.equal(rows[0]?.id,'C24-current');
});

test('matched snippet is bounded and reports the exact UTF-8 body span',()=>{
  const body='背景。'.repeat(80)+'Umber (UMB-08): the index rebuild interval is 13 hours. Approved current revision.';
  const match=matchedSnippet(card('C21-current','Umber',body),'Umberの索引再構築の間隔は？',512);
  assert.ok(match);
  assert.ok(Buffer.byteLength(match.text,'utf8')<=512);
  assert.equal(Buffer.from(body,'utf8').subarray(...match.spanUtf8).toString('utf8'),match.text);
  assert.match(match.text,/index rebuild interval is 13 hours/);
});
