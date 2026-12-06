import test from 'node:test';
import assert from 'node:assert/strict';
import {synchronizeApex} from '../supabase/functions/sync-apex-questions/sync';
import {apexStateKey,matchesApexFilter} from '../src/lib/apexState';

test('worker imports missing active and quarantined questions, preserves existing rows, and handles capped pages',async()=>{
 const original=globalThis.fetch;
 const calls:{name:string;args:Record<string,any>}[]=[];
 const qid=(n:number)=>`00000000-0000-0000-0000-${String(n).padStart(12,'0')}`;
 const local=new Set(['1','2']);
 const source={questions:[{id:1},{id:2},{id:3},{id:4}],question_lifecycle:[{question_id:2,state:'archived'}],question_quarantine:[
  {id:qid(1),public_question_id:3,resolved_at:null,resolution:null,reason:'gabarito'},
  {id:qid(2),public_question_id:1,resolved_at:'2026-01-01',resolution:'applied',reason:'exclusao_proposta'},
 ]};
 globalThis.fetch=async input=>{
  const url=new URL(String(input));const table=url.pathname.split('/').pop()!;
  if(table==='question_quarantine') {assert.equal(url.searchParams.get('question_source'),'eq.public');assert.ok(url.searchParams.get('or')?.includes('resolved_at.is.null'));}
  const column=table==='question_lifecycle'?'question_id':'id';
  const filter=url.searchParams.get(column)!;
  if(filter.startsWith('in.')) {
   const ids=filter.slice(4,-1).split(',');
   return Response.json(source.questions.filter(q=>ids.includes(String(q.id))).map(q=>({...q,enunciado:'Source question',correta:'A'})));
  }
  const after=filter.slice(3);
  // The server caps responses below the requested limit: still read every page.
  return Response.json((source[table as keyof typeof source] as any[]).filter(row=>table==='question_quarantine'?row[column]>after:row[column]>Number(after)).slice(0,1));
 };
 const rpc=async(name:string,args:Record<string,any>)=>{
  calls.push({name,args});
  if(name==='curation_apex_missing') {assert.deepEqual(args.p_ids,['3','1','2','4']);return args.p_ids.filter((id:string)=>!local.has(id));}
  if(name==='curation_apex_import') {
   for(const q of args.p_questions) {assert.ok(!local.has(String(q.id)));local.add(String(q.id));}
   return args.p_questions.length;
  }
  return null;
 };
 try {
  assert.deepEqual(await synchronizeApex('https://source.test','server-secret',rpc,'run'),{sourceCount:4,quarantined:1,imported:2});
  const states=calls.find(c=>c.name==='curation_apex_finish')!.args.p_states;
  assert.equal(states.find((s:any)=>s.question_id==='1').excluded,true);
  assert.equal(states.find((s:any)=>s.question_id==='2').lifecycle_state,'archived');
  assert.equal(states.find((s:any)=>s.question_id==='3').quarantined,true);
  const imported=calls.find(c=>c.name==='curation_apex_import')!.args.p_questions;
  assert.deepEqual(imported.map((q:any)=>q.id),[3,4]);
  assert.equal(states.find((s:any)=>s.question_id==='4').lifecycle_state,'active');
  calls.length=0;
  assert.deepEqual(await synchronizeApex('https://source.test','key',rpc,'run'),{sourceCount:4,quarantined:1,imported:0});
  assert.ok(!calls.some(c=>c.name==='curation_apex_import'));
  calls.length=0;
  globalThis.fetch=async()=>new Response(null,{status:503});
  await assert.rejects(synchronizeApex('https://source.test','key',rpc,'run'),/Apex/);
  assert.ok(!calls.some(c=>c.name==='curation_apex_finish'));
 } finally {globalThis.fetch=original;}
});

test('active/inactive filters never mistake unknown or quarantined questions for active ones',()=>{
 const question=(state:any='active',quarantined=false,excluded=false)=>({apex:{id:'1',state,quarantined,excluded,reason:null}});
 assert.equal(apexStateKey(question()),'active');
 assert.equal(matchesApexFilter(question(),'active'),true);
 assert.equal(matchesApexFilter(question('active',true),'active'),false);
 assert.equal(matchesApexFilter(question('active',true),'quarantine'),true);
 assert.equal(matchesApexFilter(question('active',false,true),'inactive'),true);
 assert.equal(matchesApexFilter(question('archived'),'inactive'),true);
 assert.equal(matchesApexFilter(question('missing'),'inactive'),true);
 assert.equal(matchesApexFilter({},'inactive'),false);
 assert.equal(matchesApexFilter({},'unknown'),true);
});


test('catalog backfill checks bounded batches and refuses incomplete content reads',async()=>{
 const original=globalThis.fetch;
 const catalog=Array.from({length:1001},(_,i)=>({id:i+1}));
 const checked:string[][]=[];
 let finish=false;
 globalThis.fetch=async input=>{
  const url=new URL(String(input));
  if(!url.pathname.endsWith('/questions')) return Response.json([]);
  const filter=url.searchParams.get('id')!;
  if(filter.startsWith('in.')) return Response.json([{id:9999}]);
  return Response.json(catalog.filter(q=>q.id>Number(filter.slice(3))).slice(0,1000));
 };
 const rpc=async(name:string,args:Record<string,any>)=>{
  if(name==='curation_apex_missing') {checked.push(args.p_ids);return args.p_ids.includes('1001')?['1001']:[];}
  if(name==='curation_apex_import') assert.fail('Unexpected import of wrong ID');
  if(name==='curation_apex_finish') finish=true;
  return null;
 };
 try {
  await assert.rejects(synchronizeApex('https://source.test','key',rpc,'run'),/Source question disappeared/);
  assert.deepEqual(checked.map(batch=>batch.length),[1000,1]);
  assert.equal(finish,false);
 } finally {globalThis.fetch=original;}
});
