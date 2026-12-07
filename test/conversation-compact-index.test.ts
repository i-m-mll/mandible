import { expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ConversationStructureCache, projectConversationCache, CONVERSATION_STRUCTURE_CACHE_VERSION } from '../src/conversations/structure-cache';
import { blockRevision, indexDisplayFragments } from '../src/conversations/display-indexing';
import { CURRENT_CONVERSATION_SOURCE_EPOCHS } from '../src/conversations/source-types';
import { testRuntimeRoot } from './helpers/runtime-isolation';
import type { ChatItem, ConversationBlock } from '../src/parsers/types';
import { buildReadingManifest, planConversationReading } from '../src/presentation/reading-manifest';
import { readingNodeDisclosures, readingDisclosureState } from '../src/presentation/reading-disclosures';
import { projectDisplayFragments } from '../src/presentation/fragments';
import { defaultDisplayEventsFromBlocks } from '../src/conversations/display-context';

const epochs=CURRENT_CONVERSATION_SOURCE_EPOCHS;
const manifest=(version:string,count:number)=>({conversation_id:'conv',source_version_id:version,parser_format:epochs.parserFormat,parser_version:epochs.parserVersion,normalization_version:epochs.normalizationVersion,redaction_epoch:epochs.redactionEpoch,block_count:count});
function block(position:number,item:ChatItem):Omit<ConversationBlock,'id'|'conversation_id'> {
  return {position,type:item.type==='tool-call'?item.phase==='call'?'tool_use':'tool_result':item.type==='activity'?'event':'assistant_message',role:item.role,content:'source body',timestamp:null,metadata:{chat_item:item}};
}
function item(position:number):ChatItem {
  return {type:'tool-call',role:'assistant',phase:'call',tool_id:'Native[ID]:雪',tool_name:'CustomCASE',input:{code:'private code'},identity:{provider:'codex',session_id:'session"雪',native_tool_id:'Native[ID]:雪',native_turn_id:'turn:opaque',source_record_ordinal:position,source_sub_block_ordinal:0},provenance:{provider:'codex',source:'verified-provider-transcript',source_event_type:'function_call'},parts:[],content_completion:'complete'};
}
const rows=(blocks:readonly Omit<ConversationBlock,'id'|'conversation_id'>[],parent:(position:number)=>number|null)=>blocks.map(value=>({position:value.position,type:value.type,role:value.role,parentPosition:parent(value.position),recordOffset:value.position*10,recordLength:10,recordOrdinal:value.position,subBlockOrdinal:0}));
/** Appends `added` to ledger version `prior`, re-deriving display facts from the prior's resume position as the source store does. */
function append(cache:ConversationStructureCache,prior:string,manifest:ReturnType<typeof manifest>,earlier:readonly Omit<ConversationBlock,'id'|'conversation_id'>[],added:ReturnType<typeof rows>,blocks:readonly Omit<ConversationBlock,'id'|'conversation_id'>[],parent:(position:number)=>number|null) {
  const all=[...earlier,...blocks];
  const base=cache.appendBase('conv',prior,epochs,added.map(row=>({position:row.position,revision:blockRevision(all[row.position],row.parentPosition),recordOffset:row.recordOffset,recordLength:row.recordLength})))!;
  cache.appendRows(manifest,base,added,new Map(),indexDisplayFragments(all.filter(value=>value.position>=base.resume.position),'conv',parent,base.resume.seed));
}
function plan(cache:ConversationStructureCache,version:string) {
  const index=cache.readPresentationIndex('conv',version,epochs)!;
  return buildReadingManifest({conversationId:'conv',positionSpaceId:'space',sourceVersionId:version,publicationRevision:1,blockCount:index.positions.length,...index,readingContext:cache.readReadingContext('conv',version,0,index.positions.length-1,epochs)!});
}

it('keeps admitted readers and disclosure identity while a late result updates its prior owner',()=>{
  const root=path.join(testRuntimeRoot,'compact-reader');fs.mkdirSync(root,{recursive:true});
  const cache=new ConversationStructureCache(undefined,{cachePath:path.join(root,'cache')});
  const call=block(0,item(0));
  try {
    cache.replaceRows(manifest('before',1),rows([call],()=>null),new Map(),indexDisplayFragments([call],'conv',()=>null));
    const admitted=cache.openReadSession();
    try {
      const before=plan(admitted.cache,'before');const member=before.members[0];const expanded={[member.disclosures!.keys[0]]:true};
      const resultItem:ChatItem={...item(1),type:'tool-call',role:'tool',phase:'result',output:'failed',execution_outcome:'failed'};
      const result=block(1,resultItem);result.metadata.display_tool_error=true;
      append(cache,'before',manifest('after',2),[call],rows([result],()=>0),[result],position=>position===1?0:null);
      const after=plan(cache,'after');
      expect(admitted.cache.readPresentationIndex('conv','after',epochs)).toBeNull();
      expect(plan(admitted.cache,'before').members[0].dependencyRevision).toBe(member.dependencyRevision);
      expect(after.members[0].disclosures).toEqual(member.disclosures);
      expect(after.members[0].handoffKeys).toEqual(expect.arrayContaining(before.members[0].handoffKeys));
      expect(after.members[0].sourcePositions).toEqual([0,1]);
      expect(after.members[0].dependencyRevision).not.toBe(member.dependencyRevision);
      expect(planConversationReading(after,expanded).rows[0].key).toBe(planConversationReading(before,expanded).rows[0].key);
      expect(cache.readDisplayContext('conv','after',[1],epochs)?.aliases).toEqual([{position:1,fragment_id:'0:tool:0'}]);
    } finally {admitted.close();}
  } finally {cache.close();fs.rmSync(root,{recursive:true,force:true});}
});

it('retains exact source disclosure constructors and the system speaker of an unmatched tool result',()=>{
  const cache=new ConversationStructureCache(undefined,{cachePath:':memory:'});
  const result=block(0,{...item(0),type:'tool-call',role:'tool',phase:'result',output:'orphan'});
  try {
    const incomplete=cache.beginGeneration(manifest('incomplete',1),{position:1,seed:{},carry:{awaitingIntent:null,model:null}});
    cache.appendGeneration(incomplete,{rows:rows([result],()=>null)});
    expect(()=>cache.completeGeneration(incomplete)).toThrow('position facts are incomplete');
    expect(cache.readPresentationIndex('conv','incomplete',epochs)).toBeNull();
    cache.discardGeneration(incomplete);
    const events=defaultDisplayEventsFromBlocks([{...result,parentPosition:null}],'conv');
    const visible=projectDisplayFragments(events,true)[0];
    cache.replaceRows(manifest('orphan',1),rows([result],()=>null),new Map(),indexDisplayFragments([result],'conv',()=>null));
    const stored=cache.readPresentationIndex('conv','orphan',epochs)!.fragments[0];
    expect(stored.speaker).toBe('system');
    expect(stored.disclosures).toEqual(readingNodeDisclosures(visible.node));
    expect(planConversationReading(plan(cache,'orphan'),{}).rows[0].sourcePositions).toEqual([0]);
    const message=(position:number,text:string)=>block(position,{type:'message',role:'assistant',identity:{...item(position).identity,native_turn_id:undefined,native_tool_id:undefined,native_item_id:`message-${position}`},
      provenance:item(position).provenance,parts:[{type:'text',text}],content_completion:'complete'});
    const messages=[message(0,'Earlier'),message(1,'<oai-mem-citation>\n<citation_entries>\nMEMORY.md:1|note=[source]\n</citation_entries>\n<rollout_ids>\nnative-rollout\n</rollout_ids>\n</oai-mem-citation>')];
    const projected=projectDisplayFragments(defaultDisplayEventsFromBlocks(messages.map(value=>({...value,parentPosition:null})),'conv'),true);
    cache.replaceRows(manifest('missing-native-turn',messages.length),rows(messages,()=>null),new Map(),indexDisplayFragments(messages,'conv',()=>null));
    const directive=cache.readPresentationIndex('conv','missing-native-turn',epochs)!.fragments.find(fragment=>fragment.activity?.kind==='directive-memory')!;
    const visibleDirective=projected.find(fragment=>fragment.node.kind==='activity'&&fragment.node.item.type==='provider-directive')!;
    const expected=readingNodeDisclosures(visibleDirective.node);
    expect(directive.disclosures).toEqual(expected);
    expect(expected.keys).toEqual(['activity:provider-directive:cblk:conv:0:cblk:conv:1:0']);
    const expanded={[expected.keys[0]]:true};
    expect(readingDisclosureState(directive.disclosures,expanded)).toEqual([[expected.keys[0],true]]);

  } finally {cache.close();}
});

it('admits timer cancellation between projection batches without a custom scheduling callback',async()=>{
  const root=path.join(testRuntimeRoot,'compact-projection-cancel');fs.mkdirSync(root,{recursive:true});
  const source=new ConversationStructureCache(undefined,{cachePath:path.join(root,'source')});
  const call=block(0,item(0));
  try {
    source.replaceRows(manifest('ready',1),rows([call],()=>null),new Map(),indexDisplayFragments([call],'conv',()=>null));
    const controller=new AbortController();const reason=new Error('projection cancelled at timer barrier');
    const barrier=new Promise<void>(resolve=>setImmediate(()=>{controller.abort(reason);resolve();}));
    const destination=path.join(root,`selected.v${CONVERSATION_STRUCTURE_CACHE_VERSION}`);
    await expect(projectConversationCache(source.cachePath,destination,[manifest('ready',1)],{batchSize:1,signal:controller.signal})).rejects.toBe(reason);
    await barrier;
    const selected=new ConversationStructureCache(undefined,{cachePath:destination,readonly:true});
    try {expect(selected.readPresentationIndex('conv','ready',epochs)).toBeNull();}finally{selected.close();}
  } finally {source.close();fs.rmSync(root,{recursive:true,force:true});}
});

it('round-trips body-free thread observations and provider frame evidence through selected generation projection',async()=>{
  const source=new ConversationStructureCache(undefined,{cachePath:':memory:'});
  const selected=new ConversationStructureCache(undefined,{cachePath:':memory:'});
  const target='native-child';
  const call=block(0,{...item(0),type:'tool-call',phase:'call',tool_name:'codex_app__wait_threads',input:{targets:[{threadId:target,hostId:'local'}]}});
  const output=JSON.stringify({timedOut:false,polls:[{thread:{id:target},latestAssistantMessage:{text:'preserved report',phase:'final_answer',truncated:true,originalChars:32186}}]});
  const result=block(1,{...item(1),type:'tool-call',role:'tool',phase:'result',output});
  result.metadata.display_tool_execution={state:'completed',provenance:'paired-result'};
  result.metadata.display_tool_frame={kind:'codex-script',payloadStart:0,payloadEnd:output.length,timingScope:'wrapper',state:'completed',wallTimeSeconds:12.3};
  try {
    const blocks=[call,result];
    source.replaceRows(manifest('facts',2),rows(blocks,position=>position===1?0:null).map(row=>({...row,toolEvidence:blocks[row.position].metadata})),new Map(),indexDisplayFragments(blocks,'conv',position=>position===1?0:null));
    await source.projectGenerationsTo(selected,[manifest('facts',2)]);
    const observation=selected.readPresentationIndex('conv','facts',epochs)!.fragments[0].activity!.observation!;
    expect(observation).toMatchObject({operation:'thread-wait',targets:[{kind:'thread',provider:'codex',sessionId:target}],execution:{state:'completed'},timing:{elapsedSeconds:12.3},reportKind:'final',payload:{state:'unloaded'}});
    expect(JSON.stringify(observation)).not.toContain('preserved report');
    expect(selected.readPosition('conv','facts',1,epochs)?.toolEvidence?.display_tool_frame).toEqual(result.metadata.display_tool_frame);
    source.replaceRows(manifest('call-only',1),rows([call],()=>null),new Map(),indexDisplayFragments([call],'conv',()=>null));
    expect(source.readPresentationIndex('conv','call-only',epochs)!.fragments[0].activity!.observation!.payload.state).toBe('none');
    append(source,'call-only',manifest('split',2),[call],rows([result],()=>0).map(row=>({...row,toolEvidence:result.metadata})),[result],position=>position===1?0:null);
    expect(source.readPresentationIndex('conv','split',epochs)!.fragments[0].activity!.observation).toEqual(observation);
    result.metadata.display_tool_execution={state:'unknown',provenance:'native-wrapper'};
    result.metadata.display_tool_frame.state='running';
    source.replaceRows(manifest('yielded',2),rows(blocks,position=>position===1?0:null).map(row=>({...row,toolEvidence:blocks[row.position].metadata})),new Map(),indexDisplayFragments(blocks,'conv',position=>position===1?0:null));
    expect(source.readPresentationIndex('conv','yielded',epochs)!.fragments[0].activity!.observation!.execution).toEqual(result.metadata.display_tool_execution);
  } finally {source.close();selected.close();}
});

it('rejects changed physical observation columns despite matching format metadata',async()=>{
  const {default:SqliteDatabase}=await import('../src/sqlite');
  const root=path.join(testRuntimeRoot,'compact-admission');fs.mkdirSync(root,{recursive:true});
  const cache=new ConversationStructureCache(undefined,{cachePath:path.join(root,'cache')});
  const physical=cache.cachePath;cache.close();
  const changed=new SqliteDatabase(physical);
  try {changed.exec('ALTER TABLE cache_fragment_operations ADD COLUMN unrelated INTEGER');}finally{changed.close();}
  try {expect(()=>new ConversationStructureCache(undefined,{cachePath:physical,readonly:true})).toThrow('column contract mismatch');}
  finally{fs.rmSync(root,{recursive:true,force:true});}
});
