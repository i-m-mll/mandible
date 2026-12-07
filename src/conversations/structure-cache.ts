import { providerEvidenceWriter, readProviderEvidence, type ProviderIndexEvidence } from './index-provider-evidence.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { CONVERSATION_CACHE_FORMAT, CONVERSATION_CACHE_TABLES, cacheEncoder, conversationCacheSchemaIdentity, validateConversationCacheColumns, wordSql, nativeSql, type CacheGeneration } from './index-storage.js';
import { writeDisplayIndex, writeClientIntent, readCompleteDisplayIndex, readDisplayContextPlan, type DisplayIndexInput, type DisplayContextPlan } from './display-index.js';
import type { DerivedDisplay } from './display-indexing.js';
import type { FoldSeed } from '../presentation/model.js';
import { nextReadingContext, type ReadingContextEntry, type ReadingContextState } from './reading-context.js';
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

import SqliteDatabase from "../sqlite.js";

import type { Db } from "../db.js";
import type { BlockType, ParserCarry, Role } from "../parsers/types.js";
import { conversationSourceEpochsMatch, type ConversationSourceEpochs, type ParsedLinks } from "./source-types.js";

import { conversationStructureCachePath, CONVERSATION_STRUCTURE_CACHE_VERSION } from "./structure-cache-path.js";
export { CONVERSATION_STRUCTURE_CACHE_VERSION } from "./structure-cache-path.js";

const BLOCK_TYPES: readonly BlockType[] = [
  "user_message",
  "assistant_message",
  "thinking",
  "plan",
  "tool_use",
  "tool_result",
  "system",
  "event",
];
const ROLES: readonly Role[] = ["user", "assistant", "system", "tool"];

const BLOCK_TYPE_TO_CODE = new Map(BLOCK_TYPES.map((value, index) => [value, index]));
const ROLE_TO_CODE = new Map(ROLES.map((value, index) => [value, index]));

export interface SparseConversationBlockRow {
  conversationId: string;
  sourceVersionId: string;
  position: number;
  type: BlockType;
  role: Role;
  parentPosition: number | null;
  toolEvidence?: ProviderIndexEvidence;
  recordOffset: number;
  recordLength: number;
  recordOrdinal: number;
  subBlockOrdinal: number;
  model?: string | null;
  clientIntentId?: string | null;
  parserFormat: string;
  parserVersion: string;
  normalizationVersion: string;
  redactionEpoch: number;
}

export interface SparseConversationPage {
  rows: SparseConversationBlockRow[];
  total: number;
  offset: number;
  limit: number;
}

interface CacheConversationRow {
  cache_id: number;
  conversation_id: string;
  source_version_id: string;
  parser_format: string;
  parser_version: string;
  normalization_version: string;
  redaction_epoch: number;
  block_count: number;
}

interface CacheBlockRow {
  position: number;
  type_code: number;
  role_code: number;
  parent_position: number | null;
  record_offset: number;
  record_length: number;
  record_ordinal: number;
  sub_block_ordinal: number;
  model: string | null;
  client_intent_id: string | null;
}

export interface SourceManifestRow {
  conversation_id: string;
  source_version_id: string;
  parser_format: string;
  parser_version: string;
  normalization_version: string;
  redaction_epoch: number;
  block_count: number;
}

export interface ConversationStructureCacheOptions {
  cachePath?: string;
  readonly?: boolean;
  maxBytes?: number;
}

export function defaultConversationStructureCachePath(db?: Db): string {
  return conversationStructureCachePath(db?.name ?? "", process.env.MANDIBLE_CONVERSATION_STRUCTURE_DB);
}

export function sparseConversationBlockId(conversationId: string, position: number): string {
  return `cblk:${conversationId}:${position}`;
}

export function sparseConversationBlockPosition(
  conversationId: string,
  blockRef: string,
): number | null {
  const prefix = `cblk:${conversationId}:`;
  if (!blockRef.startsWith(prefix)) return null;
  const raw = blockRef.slice(prefix.length);
  if (!/^\d+$/.test(raw)) return null;
  const position = Number(raw);
  return Number.isSafeInteger(position) ? position : null;
}

export function parseSparseConversationBlockId(
  blockRef: string,
): { conversationId: string; position: number } | null {
  if (!blockRef.startsWith("cblk:")) return null;
  const separator = blockRef.lastIndexOf(":");
  if (separator <= "cblk:".length) return null;
  const conversationId = blockRef.slice("cblk:".length, separator);
  const rawPosition = blockRef.slice(separator + 1);
  if (!conversationId || !/^\d+$/.test(rawPosition)) return null;
  const position = Number(rawPosition);
  return Number.isSafeInteger(position) ? { conversationId, position } : null;
}

function blockTypeCode(type: string): number {
  const code = BLOCK_TYPE_TO_CODE.get(type as BlockType);
  if (code === undefined) throw new Error(`unsupported conversation block type: ${type}`);
  return code;
}

function roleCode(role: string): number {
  const code = ROLE_TO_CODE.get(role as Role);
  if (code === undefined) throw new Error(`unsupported conversation block role: ${role}`);
  return code;
}

function decodeType(code: number): BlockType {
  const type = BLOCK_TYPES[code];
  if (!type) throw new Error(`invalid cached conversation block type code: ${code}`);
  return type;
}

function decodeRole(code: number): Role {
  const role = ROLES[code];
  if (!role) throw new Error(`invalid cached conversation block role code: ${code}`);
  return role;
}

function toolKey(toolId: string): Buffer {
  // A 128-bit binary digest keeps the lookup compact without squeezing the key
  // through JavaScript's 53-bit integer ceiling.
  return createHash("sha256").update(toolId).digest().subarray(0, 16);
}

/** A Codex exec cell's key in `cache_tool_links`, in its own namespace beside tool ids. */
function cellKey(cellId: string): Buffer {
  return createHash("sha256").update("codex-cell\0").update(cellId).digest().subarray(0, 16);
}

const NO_LINKS: ParsedLinks = { intents: [], cells: [], carry: { awaitingIntent: null, model: null } };

/** How long a superseded version stays readable; a reader admitted earlier holds its own WAL snapshot. */
export const STRUCTURE_RETENTION_WINDOW_MS = 10 * 60_000;

type BlockWrite = Omit<SparseConversationBlockRow,'conversationId'|'sourceVersionId'|'parserFormat'|'parserVersion'|'normalizationVersion'|'redactionEpoch'>;
type WriteBatch = {rows?:readonly BlockWrite[];display?:DisplayIndexInput;tools?:ReadonlyMap<string,number>;toolKeys?:Array<{key:Uint8Array;position:number}>;links?:ParsedLinks};
/** A version the ledger currently points at, under its epochs; a known block count must also match. */
export type RetainedStructureVersion = {conversationId:string;sourceVersionId:string;epochs:ConversationSourceEpochs;blockCount?:number};

/**
 * Where a version's derivations restart: the display fold's resume position and
 * seed, and the user message still awaiting its client intent event.
 */
export type VersionResume = {position:number;seed:FoldSeed;carry:ParserCarry};
/** The version an append continues: its lineage, block count and resume point. */
export type AppendBase = {cacheId:number;versionId:string;count:number;resume:VersionResume};
/** An incoming block at a position, as the overlap check compares it with a stored row. */
export type IncomingBlock = {position:number;revision:string;recordOffset:number;recordLength:number};

const epochsOf=(manifest:SourceManifestRow):ConversationSourceEpochs=>({parserFormat:manifest.parser_format,parserVersion:manifest.parser_version,normalizationVersion:manifest.normalization_version,redactionEpoch:manifest.redaction_epoch});
/** Tables holding display facts derived by the fold, rewritten from a version's resume position on. */
const DERIVED_TABLES=['cache_display_fragments','cache_fragment_disclosures','cache_fragment_operations','cache_operation_targets','cache_execution_steps'] as const;

/**
 * Disposable directory from normalized block positions to exact provider JSONL
 * record ranges, with the presentation facts derived from them. It holds no
 * message bodies; its text is bounded identifiers and labels such as native ids,
 * tool names and operation subjects. A lineage is one generation per conversation
 * and parser epochs, and each source version is a prefix of it recorded in
 * `cache_versions`, so an append writes only its new rows. Deleting the file
 * costs a rebuild and cannot lose user data.
 */
export class ConversationStructureCache {
  readonly cachePath: string;
  private readonly cache: SqliteDatabase;
  private activeReaders = 0;
  private readonly words = new Map<number, string>();

  constructor(mainDb?: Db, options: ConversationStructureCacheOptions = {}) {
    this.cachePath = options.readonly ? options.cachePath! : options.cachePath
      ? conversationStructureCachePath("", options.cachePath)
      : defaultConversationStructureCachePath(mainDb);
    if (!options.readonly && this.cachePath !== ":memory:") fs.mkdirSync(path.dirname(this.cachePath), { recursive: true });
    this.cache = new SqliteDatabase(this.cachePath, options.readonly ? { readonly: true, fileMustExist: true } : undefined);
    if (options.readonly) {
      this.validateFormat();
      this.cache.pragma("query_only = ON");
      return;
    }
    this.cache.pragma("journal_mode = WAL");
    this.cache.pragma("synchronous = NORMAL");
    this.cache.pragma("foreign_keys = ON");
    const initialized = this.cache.prepare("SELECT name FROM sqlite_master WHERE name = 'cache_meta'").get();
    if (!initialized) this.cache.transaction(() => this.initialize()).immediate();
    this.validateFormat();
    if(options.maxBytes!==undefined)this.setByteLimit(options.maxBytes);
  }

  private validateFormat(): void {
    try {
    const row=this.cache.prepare("SELECT value FROM cache_meta WHERE key='schema_version'").get() as {value:string}|undefined;
    const identity=this.cache.prepare("SELECT value FROM cache_meta WHERE key='schema_identity'").get() as {value:string}|undefined;
    if(row?.value!==String(CONVERSATION_STRUCTURE_CACHE_VERSION)||identity?.value!==conversationCacheSchemaIdentity){throw new Error('Conversation cache format mismatch');}
    validateConversationCacheColumns(this.cache);
    } catch(error) {this.cache.close();throw error;}
  }

  private initialize(): void {
    const initialized = this.cache.prepare("SELECT name FROM sqlite_master WHERE name = 'cache_meta'").get();
    if (initialized) return;
    this.cache.exec(CONVERSATION_CACHE_FORMAT.schema);
    this.cache.prepare("INSERT INTO cache_meta (key, value) VALUES ('schema_version', ?)")
      .run(String(CONVERSATION_STRUCTURE_CACHE_VERSION));
    this.cache.prepare("INSERT INTO cache_meta(key,value) VALUES('schema_identity',?)").run(conversationCacheSchemaIdentity);
  }

  setByteLimit(maxBytes:number):void {
    if(!Number.isSafeInteger(maxBytes)||maxBytes<1)throw new Error('Invalid conversation cache byte limit');
    const pageSize=Number(this.cache.pragma('page_size',{simple:true}));
    this.cache.pragma(`max_page_count = ${Math.max(1,Math.floor(maxBytes/pageSize))}`);
  }

  private word(code:number):string {
    let value=this.words.get(code);
    if(value===undefined) {
      const row=this.cache.prepare('SELECT value FROM cache_dictionary WHERE code=?').get(code) as {value:string}|undefined;
      if(!row)throw new Error(`Missing conversation cache dictionary code: ${code}`);
      this.words.set(code,value=row.value);
    }
    return value;
  }

  /** Copies each manifest's exact prefix; dictionary codes are re-encoded for the destination file. */
  async projectGenerationsTo(destination:ConversationStructureCache,manifests:readonly SourceManifestRow[],options:{signal?:AbortSignal;maxBytes?:number;batchSize?:number;cooperate?:()=>Promise<void>}={}):Promise<{generations:number;rows:number}> {
    const batchSize=options.batchSize??512;if(!Number.isSafeInteger(batchSize)||batchSize<1)throw new Error('Invalid projection batch size');
    let rows=0,generations=0;
    if(options.maxBytes!==undefined)destination.setByteLimit(options.maxBytes);
    const check=()=>{options.signal?.throwIfAborted();if(options.maxBytes!==undefined) {
      const bytes=['','-wal','-shm'].reduce((sum,suffix)=>sum+(fs.existsSync(destination.cachePath+suffix)?fs.statSync(destination.cachePath+suffix).size:0),0);
      if(bytes>options.maxBytes)throw new Error('Conversation cache projection exceeds its byte budget');
    }};
    this.cache.exec('BEGIN');
    try {
      for(const manifest of manifests) {
        check();const source=this.cachedConversation(manifest.conversation_id,manifest.source_version_id,epochsOf(manifest));
        if(!source||source.block_count!==manifest.block_count)continue;
        if(destination.hasCompleteConversation(manifest.conversation_id,manifest.source_version_id,manifest.block_count,epochsOf(manifest)))continue;
        const target=destination.beginGeneration(manifest,this.versionResume(source.cache_id,manifest.source_version_id));
        try {
          const encoder=cacheEncoder(destination.cache,target);
          for(const table of CONVERSATION_CACHE_TABLES) {
            if(table==='cache_versions')continue;
            const {position,words}=CONVERSATION_CACHE_FORMAT.tables[table] as {position:string|null;words:readonly string[]};
            const tableInfo=this.cache.prepare(`PRAGMA table_info(${table})`).all() as Array<{name:string;pk:number}>;
            const columns=tableInfo.map(column=>column.name);
            const insert=destination.cache.prepare(`INSERT INTO ${table}(${columns.join(',')}) VALUES(${columns.map(()=>'?').join(',')})`);
            const cursorColumns=tableInfo.filter(column=>column.pk>0&&column.name!=='cache_conversation_id').sort((left,right)=>left.pk-right.pk).map(column=>column.name);
            const value=(row:Record<string,unknown>,column:string):unknown=>column==='cache_conversation_id'?target
              :words.includes(column)?encoder.word(row[column]===null?null:this.word(Number(row[column])))
              :table==='cache_reading_scopes'&&column==='end'?Math.min(Number(row.end),source.block_count-1):row[column];
            let cursor:unknown[]|undefined;
            while(true) {
              check();const after=cursor?` AND (${cursorColumns.join(',')})>(${cursorColumns.map(()=>'?').join(',')})`:'';
              const batch=this.cache.prepare(`SELECT * FROM ${table} WHERE cache_conversation_id=?${position?` AND ${position}<?`:''}${after} ORDER BY ${cursorColumns.join(',')} LIMIT ?`)
                .all(source.cache_id,...(position?[source.block_count]:[]),...(cursor??[]),batchSize) as Array<Record<string,unknown>>;
              if(!batch.length)break;
              destination.cache.transaction(()=>{for(const row of batch)insert.run(...columns.map(column=>value(row,column)));})();
              rows+=batch.length;const last=batch[batch.length-1];cursor=cursorColumns.map(column=>last[column]);check();if(options.cooperate)await options.cooperate();else await yieldToEventLoop();
            }
          }
          destination.completeGeneration(target);generations++;
        } catch(error) {destination.discardGeneration(target);throw error;}
      }
      return {generations,rows};
    } finally {this.cache.exec('ROLLBACK');}
  }

  close(): void {
    this.cache.close();
  }

  clear(): void {
    this.cache.exec("DELETE FROM cache_conversations");
  }

  /** Opens a new lineage holding one version, built in batches before it becomes readable. */
  beginGeneration(manifest: SourceManifestRow, resume: VersionResume, options:{replaceReady?:boolean}={}): number {
    return this.cache.transaction(() => {
      const existing=this.cachedConversation(manifest.conversation_id,manifest.source_version_id,epochsOf(manifest));
      if(existing&&existing.block_count===manifest.block_count&&!options.replaceReady)return existing.cache_id;
      this.cache.prepare(`DELETE FROM cache_conversations WHERE conversation_id=? AND ready=0
        AND cache_id IN (SELECT cache_conversation_id FROM cache_versions WHERE source_version_id=?)`).run(manifest.conversation_id,manifest.source_version_id);
      const id=Number(this.cache.prepare('INSERT INTO cache_conversations(conversation_id,parser_format,parser_version,normalization_version,redaction_epoch,updated_at) VALUES(?,?,?,?,?,?)')
        .run(manifest.conversation_id,manifest.parser_format,manifest.parser_version,manifest.normalization_version,manifest.redaction_epoch,Date.now()).lastInsertRowid);
      this.insertVersion(id,manifest,resume);
      return id;
    })();
  }

  private insertVersion(cacheId:number,manifest:SourceManifestRow,resume:VersionResume):void {
    const encoder=cacheEncoder(this.cache,cacheId);
    this.cache.prepare('INSERT OR REPLACE INTO cache_versions(cache_conversation_id,source_version_id,block_count,resume_position,resume_turn,awaiting_intent,carry_model) VALUES(?,?,?,?,?,?,?)')
      .run(cacheId,manifest.source_version_id,manifest.block_count,resume.position,encoder.native(resume.seed.renderedTurn),resume.carry.awaitingIntent,encoder.word(resume.carry.model));
  }

  private versionResume(cacheId:number,versionId:string):VersionResume {
    const row=this.cache.prepare(`SELECT v.resume_position,${nativeSql('v','resume_turn')} AS turn,v.awaiting_intent,${wordSql('v.carry_model')} AS model FROM cache_versions v WHERE v.cache_conversation_id=? AND v.source_version_id=?`).get(cacheId,versionId) as {resume_position:number;turn:string|null;awaiting_intent:number|null;model:string|null}|undefined;
    if(!row)throw new Error('Structure version is missing');
    return {position:row.resume_position,seed:row.turn===null?{}:{renderedTurn:row.turn},carry:{awaitingIntent:row.awaiting_intent,model:row.model}};
  }

  appendGeneration(cacheId:number,batch:WriteBatch):void {
    this.cache.transaction(()=>{
      const generation=this.cache.prepare('SELECT ready FROM cache_conversations WHERE cache_id=?').get(cacheId) as {ready:number}|undefined;
      if(!generation||generation.ready)throw new Error('Index generation is not building');
      this.writeBatch(cacheId,batch);
    })();
  }

  private writeBatch(cacheId:number,batch:WriteBatch,receiptApplies?:Parameters<typeof writeDisplayIndex>[3]):void {
    const previousRow=this.cache.prepare('SELECT position,type_code,role_code,activity_owner,action_start FROM cache_blocks WHERE cache_conversation_id=? ORDER BY position DESC LIMIT 1').get(cacheId) as {position:number;type_code:number;role_code:number;activity_owner:number|null;action_start:number}|undefined;
    let previous:ReadingContextState|null=previousRow?{position:previousRow.position,type:decodeType(previousRow.type_code),role:decodeRole(previousRow.role_code),activity_owner:previousRow.activity_owner,action_scope:{start:previousRow.action_start,end:previousRow.position}}:null;
    const parent=this.cache.prepare('SELECT activity_owner FROM cache_blocks WHERE cache_conversation_id=? AND position=?');
    const scope=this.cache.prepare('INSERT INTO cache_reading_scopes VALUES(?,?,?) ON CONFLICT(cache_conversation_id,start) DO UPDATE SET end=excluded.end');
    const insert=this.cache.prepare('INSERT INTO cache_blocks(cache_conversation_id,position,type_code,role_code,parent_position,record_offset,record_length,record_ordinal,sub_block_ordinal,model,client_intent_id,activity_owner,action_start) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
    const writeEvidence=providerEvidenceWriter(this.cache,cacheId);
    const encoder=cacheEncoder(this.cache,cacheId);
    for(const row of batch.rows??[]) {
      const owner=row.parentPosition===null?null:parent.get(cacheId,row.parentPosition) as {activity_owner:number|null}|undefined;
      previous=nextReadingContext(row,previous,owner?.activity_owner??null);
      scope.run(cacheId,previous.action_scope.start,row.position);
      writeEvidence(row.position,row.toolEvidence);
      insert.run(cacheId,row.position,blockTypeCode(row.type),roleCode(row.role),row.parentPosition,row.recordOffset,row.recordLength,row.recordOrdinal,row.subBlockOrdinal,encoder.word(row.model),row.clientIntentId??null,previous.activity_owner,previous.action_scope.start);
    }
    if(batch.display)writeDisplayIndex(this.cache,cacheId,batch.display,receiptApplies);
    const insertTool=this.cache.prepare('INSERT INTO cache_tool_links VALUES(?,?,?) ON CONFLICT(cache_conversation_id,tool_key) DO UPDATE SET position=excluded.position');
    for(const [key,position] of batch.tools??[])insertTool.run(cacheId,toolKey(key),position);
    for(const {key,position} of batch.toolKeys??[])insertTool.run(cacheId,key,position);
    const deleteTool=this.cache.prepare('DELETE FROM cache_tool_links WHERE cache_conversation_id=? AND tool_key=?');
    for(const {cellId,position} of batch.links?.cells??[])position===null?deleteTool.run(cacheId,cellKey(cellId)):insertTool.run(cacheId,cellKey(cellId),position);
    for(const {position,clientId} of batch.links?.intents??[])writeClientIntent(this.cache,cacheId,position,clientId);
  }

  /** Checks the rows at `from <= position` against a version of `count` blocks. */
  private validateRows(cacheId:number,from:number,count:number):void {
    const rows=this.cache.prepare('SELECT COUNT(*) AS count,MIN(position) AS first,MAX(position) AS last FROM cache_blocks WHERE cache_conversation_id=? AND position>=?').get(cacheId,from) as {count:number;first:number|null;last:number|null};
    if(rows.count!==count-from||(rows.count>0&&(rows.first!==from||rows.last!==count-1)))throw new Error('Prepared conversation structure is incomplete');
    const invalid=this.cache.prepare(`SELECT 1 FROM cache_blocks b WHERE b.cache_conversation_id=? AND b.position>=? AND (b.record_offset<0 OR b.record_length<0 OR (b.parent_position IS NOT NULL AND NOT EXISTS(SELECT 1 FROM cache_blocks p WHERE p.cache_conversation_id=b.cache_conversation_id AND p.position=b.parent_position))) LIMIT 1`).get(cacheId,from);
    if(invalid)throw new Error('Invalid source coordinates in index generation');
    if(this.cache.prepare('SELECT 1 FROM cache_blocks WHERE cache_conversation_id=? AND position>=? AND revision IS NULL LIMIT 1').get(cacheId,from))throw new Error('Prepared presentation position facts are incomplete');
    if(this.cache.prepare(`SELECT 1 FROM cache_display_aliases a WHERE a.cache_conversation_id=? AND a.position>=? AND (NOT EXISTS(SELECT 1 FROM cache_blocks b WHERE b.cache_conversation_id=a.cache_conversation_id AND b.position=a.position) OR NOT EXISTS(SELECT 1 FROM cache_display_fragments f WHERE f.cache_conversation_id=a.cache_conversation_id AND f.position=a.owner_position AND f.part_kind=a.owner_kind AND f.part_ordinal=a.owner_ordinal AND f.activity_kind=0)) LIMIT 1`).get(cacheId,from))throw new Error('Prepared presentation alias owner is missing');
  }

  /** Marks the conversation's other lineages superseded; this one now serves `versionId` under its epochs. */
  private supersedeOtherLineages(cacheId:number,conversationId:string,versionId:string):void {
    const others='SELECT cache_id FROM cache_conversations WHERE conversation_id=? AND cache_id<>?';
    this.cache.prepare(`DELETE FROM cache_versions WHERE source_version_id=? AND cache_conversation_id IN (SELECT o.cache_id FROM cache_conversations o JOIN cache_conversations c ON c.cache_id=?
      WHERE o.conversation_id=c.conversation_id AND o.cache_id<>c.cache_id AND o.parser_format=c.parser_format AND o.parser_version=c.parser_version
      AND o.normalization_version=c.normalization_version AND o.redaction_epoch=c.redaction_epoch)`).run(versionId,cacheId);
    this.cache.prepare(`UPDATE cache_versions SET superseded_at=? WHERE superseded_at IS NULL AND cache_conversation_id IN (${others} AND ready=1)`).run(Date.now(),conversationId,cacheId);
    this.cache.prepare(`DELETE FROM cache_conversations WHERE conversation_id=? AND cache_id<>? AND ready=1
      AND NOT EXISTS(SELECT 1 FROM cache_versions WHERE cache_conversation_id=cache_conversations.cache_id)`).run(conversationId,cacheId);
  }

  completeGeneration(cacheId:number):void {
    this.cache.transaction(()=>{
      const lineage=this.cache.prepare('SELECT conversation_id,ready FROM cache_conversations WHERE cache_id=?').get(cacheId) as {conversation_id:string;ready:number}|undefined;
      if(!lineage)throw new Error('Index generation is missing');
      if(lineage.ready)return;
      const versions=this.cache.prepare('SELECT source_version_id,block_count FROM cache_versions WHERE cache_conversation_id=?').all(cacheId) as Array<{source_version_id:string;block_count:number}>;
      if(versions.length!==1)throw new Error('Index generation is missing its version');
      this.validateRows(cacheId,0,versions[0].block_count);
      this.supersedeOtherLineages(cacheId,lineage.conversation_id,versions[0].source_version_id);
      this.cache.prepare('UPDATE cache_conversations SET ready=1,updated_at=? WHERE cache_id=?').run(Date.now(),cacheId);
    })();
  }

  discardGeneration(cacheId:number):void {this.cache.prepare('DELETE FROM cache_conversations WHERE cache_id=? AND ready=0').run(cacheId);}

  /**
   * Resolves the version an append from ledger version `priorVersionId`
   * continues. A lineage longer than the prior holds a continuation whose
   * ledger publication did not happen: when every incoming block it overlaps
   * has the stored revision and record range, the append continues from the
   * lineage's latest version and skips them. Otherwise the lineage is deleted
   * and null is returned; the conversation is then rebuilt in one pass.
   */
  appendBase(conversationId:string,priorVersionId:string,epochs:ConversationSourceEpochs,incoming:readonly IncomingBlock[]):AppendBase|null {
    return this.cache.transaction(():AppendBase|null=>{
      const prior=this.cachedConversation(conversationId,priorVersionId,epochs);
      if(!prior)throw new Error('Append structure generation is missing');
      const latest=this.cache.prepare('SELECT source_version_id,block_count FROM cache_versions WHERE cache_conversation_id=? ORDER BY block_count DESC LIMIT 1').get(prior.cache_id) as {source_version_id:string;block_count:number};
      const base=(versionId:string,count:number):AppendBase=>({cacheId:prior.cache_id,versionId,count,resume:this.versionResume(prior.cache_id,versionId)});
      const extent=(this.cache.prepare('SELECT MAX(position)+1 AS extent FROM cache_blocks WHERE cache_conversation_id=?').get(prior.cache_id) as {extent:number}).extent;
      if(extent>latest.block_count) {
        // A continuation whose version row was swept left its rows behind; no version describes them, so the lineage cannot be continued.
        this.cache.prepare('DELETE FROM cache_conversations WHERE cache_id=?').run(prior.cache_id);
        return null;
      }
      if(latest.block_count===prior.block_count)return base(priorVersionId,prior.block_count);
      const stored=this.cache.prepare('SELECT position,revision,record_offset,record_length FROM cache_blocks WHERE cache_conversation_id=? AND position>=? AND position<? ORDER BY position')
        .all(prior.cache_id,prior.block_count,latest.block_count) as Array<{position:number;revision:Uint8Array|null;record_offset:number;record_length:number}>;
      const byPosition=new Map(incoming.map(block=>[block.position,block]));
      const matches=stored.length===latest.block_count-prior.block_count&&stored.every(row=>{const block=byPosition.get(row.position);
        return block!==undefined&&row.revision!==null&&Buffer.from(row.revision).toString('hex')===block.revision&&row.record_offset===block.recordOffset&&row.record_length===block.recordLength;});
      if(matches)return base(latest.source_version_id,latest.block_count);
      this.cache.prepare('DELETE FROM cache_conversations WHERE cache_id=?').run(prior.cache_id);
      return null;
    })();
  }

  /** Publishes a first build of `manifest` as a new lineage, written in batches. */
  replaceRows(manifest:SourceManifestRow,rows:readonly BlockWrite[],tools:ReadonlyMap<string,number>,display:DerivedDisplay,links:ParsedLinks=NO_LINKS):void {
    for(const _ of this.replaceRowsInBatches(manifest,rows,tools,display,links));
  }

  /**
   * `replaceRows` one committed batch per step. Between steps no transaction is
   * open and the generation is not ready, so a caller may yield there; a
   * generator abandoned before its end discards the generation.
   */
  *replaceRowsInBatches(manifest:SourceManifestRow,rows:readonly BlockWrite[],tools:ReadonlyMap<string,number>,display:DerivedDisplay,links:ParsedLinks=NO_LINKS):Generator<void,void,void> {
    const id=this.beginGeneration(manifest,{position:display.resume.position??manifest.block_count,seed:display.resume.seed,carry:links.carry},{replaceReady:true});
    let complete=false;
    try {
      const size=512;
      for(let offset=0;offset<rows.length;offset+=size) {
        const part=rows.slice(offset,offset+size);const first=part[0].position,last=part[part.length-1].position;
        this.appendGeneration(id,{rows:part,display:{positions:display.positions.filter(position=>position.position>=first&&position.position<=last),fragments:display.fragments.filter(fragment=>fragment.coordinate.position>=first&&fragment.coordinate.position<=last),aliases:display.aliases.filter(alias=>alias.position>=first&&alias.position<=last)}});
        yield;
      }
      this.appendGeneration(id,{tools,links});this.completeGeneration(id);complete=true;
    } finally {if(!complete)this.discardGeneration(id);}
  }

  /**
   * Publishes `manifest` by continuing `base` in place, in one transaction.
   * `rows` are the blocks past the base; `display` is derived from the base's
   * resume position with its seed, and replaces the derived facts from there on.
   */
  appendRows(manifest:SourceManifestRow,base:AppendBase,rows:readonly BlockWrite[],tools:ReadonlyMap<string,number>,display:DerivedDisplay,links:ParsedLinks=NO_LINKS):void {
    const resume=base.resume.position;
    if(display.positions.some(position=>position.position<resume)||display.positions[0]?.position!==(resume<manifest.block_count?resume:undefined))
      throw new Error('Appended display facts do not start at the resume position');
    this.cache.transaction(()=>{
      if(manifest.source_version_id!==base.versionId||manifest.block_count!==base.count) {
        for(const table of DERIVED_TABLES)this.cache.prepare(`DELETE FROM ${table} WHERE cache_conversation_id=? AND position>=?`).run(base.cacheId,resume);
        this.cache.prepare('DELETE FROM cache_display_aliases WHERE cache_conversation_id=? AND owner_position>=?').run(base.cacheId,resume);
        // Stored blocks are immutable: only the facts derived by the fold are rewritten below the base.
        this.writeBatch(base.cacheId,{rows:rows.filter(row=>row.position>=base.count),display:{...display,positions:display.positions.filter(position=>position.position>=base.count)},tools,links},
          alias=>alias.position>=base.count||alias.owner_position>=resume);
        this.validateRows(base.cacheId,base.count,manifest.block_count);
        this.insertVersion(base.cacheId,manifest,{position:display.resume.position??manifest.block_count,seed:display.resume.seed,carry:links.carry});
      }
      this.cache.prepare('UPDATE cache_versions SET superseded_at=CASE WHEN source_version_id=? THEN NULL ELSE COALESCE(superseded_at,?) END WHERE cache_conversation_id=?').run(manifest.source_version_id,Date.now(),base.cacheId);
      this.supersedeOtherLineages(base.cacheId,manifest.conversation_id,manifest.source_version_id);
    })();
  }

  private cachedConversation(conversationId: string, sourceVersionId: string, epochs?: ConversationSourceEpochs): CacheConversationRow | null {
    const conditions = epochs ? "AND c.parser_format = ? AND c.parser_version = ? AND c.normalization_version = ? AND c.redaction_epoch = ?" : "";
    return (this.cache.prepare(`
      SELECT c.cache_id, c.conversation_id, v.source_version_id, c.parser_format, c.parser_version,
             c.normalization_version, c.redaction_epoch, v.block_count
        FROM cache_versions v JOIN cache_conversations c ON c.cache_id = v.cache_conversation_id
       WHERE v.source_version_id = ? AND c.ready = 1 AND c.conversation_id = ? ${conditions}
       ORDER BY c.cache_id DESC LIMIT 1
    `).get(sourceVersionId, conversationId, ...(epochs ? [epochs.parserFormat, epochs.parserVersion, epochs.normalizationVersion, epochs.redactionEpoch] : [])) as CacheConversationRow | undefined) ?? null;
  }

  private generation(conversationId: string, sourceVersionId: string, epochs?: ConversationSourceEpochs): CacheGeneration | null {
    const conversation = this.cachedConversation(conversationId, sourceVersionId, epochs);
    return conversation ? { id: conversation.cache_id, count: conversation.block_count } : null;
  }

  /** A read-only WAL snapshot pins all admitted navigation until the source read finishes. */
  openReadSession(): { cache: ConversationStructureCache; close(): void } {
    if (this.cachePath === ":memory:") {
      this.activeReaders += 1;
      return { cache: this, close: () => { this.activeReaders -= 1; } };
    }
    const reader = new ConversationStructureCache(undefined, { cachePath: this.cachePath, readonly: true });
    try {
      reader.cache.exec("BEGIN");
      reader.cache.prepare("SELECT cache_id FROM cache_conversations LIMIT 1").get();
    } catch (error) { reader.close(); throw error; }
    return { cache: reader, close: () => { try { reader.cache.exec("ROLLBACK"); } finally { reader.close(); } } };
  }

  /**
   * Keeps what a reader can still ask for: every `retained` version, versions
   * superseded less than `windowMs` ago, and the lineages holding them. Versions
   * outside `retained` are superseded as of `now`; conversations absent from it
   * lose every lineage not written within the window.
   */
  sweep(retained: readonly RetainedStructureVersion[], options: { now?: number; windowMs?: number } = {}): { versions: number; lineages: number } {
    if (this.activeReaders > 0) return { versions: 0, lineages: 0 };
    const now = options.now ?? Date.now();
    const cutoff = now - (options.windowMs ?? STRUCTURE_RETENTION_WINDOW_MS);
    return this.cache.transaction(() => {
      this.cache.exec(`CREATE TEMP TABLE IF NOT EXISTS sweep_retained(conversation_id TEXT NOT NULL,source_version_id TEXT NOT NULL,parser_format TEXT NOT NULL,
        parser_version TEXT NOT NULL,normalization_version TEXT NOT NULL,redaction_epoch INTEGER NOT NULL,block_count INTEGER,
        PRIMARY KEY(conversation_id,source_version_id,parser_format,parser_version,normalization_version,redaction_epoch)) WITHOUT ROWID; DELETE FROM sweep_retained`);
      const retain = this.cache.prepare("INSERT OR REPLACE INTO sweep_retained VALUES(?,?,?,?,?,?,?)");
      for (const version of retained) retain.run(version.conversationId, version.sourceVersionId, version.epochs.parserFormat, version.epochs.parserVersion,
        version.epochs.normalizationVersion, version.epochs.redactionEpoch, version.blockCount ?? null);
      const isRetained = `EXISTS(SELECT 1 FROM cache_conversations c JOIN sweep_retained r ON r.conversation_id=c.conversation_id
        AND r.parser_format=c.parser_format AND r.parser_version=c.parser_version AND r.normalization_version=c.normalization_version AND r.redaction_epoch=c.redaction_epoch
        WHERE c.cache_id=cache_versions.cache_conversation_id AND r.source_version_id=cache_versions.source_version_id
        AND (r.block_count IS NULL OR r.block_count=cache_versions.block_count))`;
      // A conversation the ledger has not published yet is absent from `retained` while its first build runs or awaits publication.
      let lineages = this.cache.prepare("DELETE FROM cache_conversations WHERE conversation_id NOT IN (SELECT conversation_id FROM sweep_retained) AND updated_at<=?").run(cutoff).changes;
      this.cache.prepare(`UPDATE cache_versions SET superseded_at=? WHERE superseded_at IS NULL AND NOT ${isRetained}`).run(now);
      const versions = this.cache.prepare(`DELETE FROM cache_versions WHERE superseded_at<=? AND NOT ${isRetained}`).run(cutoff).changes;
      lineages += this.cache.prepare(`DELETE FROM cache_conversations WHERE (ready=1 AND NOT EXISTS(SELECT 1 FROM cache_versions WHERE cache_conversation_id=cache_conversations.cache_id))
        OR (ready=0 AND updated_at<=?)`).run(cutoff).changes;
      return { versions, lineages };
    })();
  }

  /** Rows the connection has changed since it opened. */
  totalChanges(): number {
    return (this.cache.prepare("SELECT total_changes() AS count").get() as { count: number }).count;
  }

  readPage(
    conversationId: string,
    sourceVersionId: string,
    options: { offset: number; limit: number; types?: readonly string[]; epochs?: ConversationSourceEpochs; prefix?: { blockCount: number; byteLength: number; verified?: boolean } },
  ): SparseConversationPage | null {
    const page = this.selectRows(conversationId, sourceVersionId, options, { offset: options.offset });
    return page && { rows: page.rows, total: page.total!, offset: options.offset, limit: options.limit };
  }

  /**
   * The next `limit` rows after position `after` (exclusive), by keyset, so a
   * scan over a type-filtered conversation stays linear. It reports no total.
   */
  readRowsAfter(
    conversationId: string,
    sourceVersionId: string,
    options: { after: number; limit: number; types?: readonly string[]; epochs?: ConversationSourceEpochs; prefix?: { blockCount: number; byteLength: number; verified?: boolean } },
  ): SparseConversationBlockRow[] | null {
    return this.selectRows(conversationId, sourceVersionId, options, { after: options.after })?.rows ?? null;
  }

  private selectRows(
    conversationId: string,
    sourceVersionId: string,
    options: { limit: number; types?: readonly string[]; epochs?: ConversationSourceEpochs; prefix?: { blockCount: number; byteLength: number; verified?: boolean } },
    bound: { offset: number } | { after: number },
  ): { rows: SparseConversationBlockRow[]; total: number | null } | null {
    const conversation = this.cachedConversation(conversationId, sourceVersionId, options.epochs);
    if (!conversation) return null;
    const typeCodes = options.types?.map(blockTypeCode);
    const conditions = ["cache_conversation_id = ?", "position < ?"];
    const params: unknown[] = [conversation.cache_id, conversation.block_count];
    if (options.prefix) {
      conditions.push("position < ?", "record_offset >= 0 AND record_length >= 0 AND record_offset + record_length <= ?",
        "(parent_position IS NULL OR (parent_position >= 0 AND parent_position < ?))");
      params.push(options.prefix.blockCount, options.prefix.byteLength, options.prefix.blockCount);
      if (!options.prefix.verified) {
        const coverage = this.cache.prepare(`SELECT COUNT(*) AS count, MIN(position) AS first, MAX(position) AS last
          FROM cache_blocks WHERE ${conditions.join(" AND ")}`).get(...params) as { count: number; first: number | null; last: number | null };
        if (coverage.count !== options.prefix.blockCount || (coverage.count > 0 && (coverage.first !== 0 || coverage.last !== coverage.count - 1))) return null;
      }
    }
    const filtered = typeCodes !== undefined && typeCodes.length > 0;
    if (filtered) {
      conditions.push(`type_code IN (${typeCodes.map(() => "?").join(",")})`);
      params.push(...typeCodes);
    }
    const where = conditions.join(" AND ");
    const total = "after" in bound ? null : filtered
      ? (this.cache.prepare(`SELECT COUNT(*) AS count FROM cache_blocks WHERE ${where}`)
        .get(...params) as { count: number }).count
      : options.prefix?.blockCount ?? conversation.block_count;
    // A ready generation holds dense positions 0..n-1, so an unfiltered offset is a position and seeks the primary key,
    // as does a keyset bound. The seek must be the only lower bound on position: SQLite picks one and would otherwise scan from 0.
    const select = `SELECT position, type_code, role_code, parent_position, record_offset,
             record_length, record_ordinal, sub_block_ordinal, ${wordSql("model")} AS model, client_intent_id FROM cache_blocks WHERE ${where}`;
    const rows = ("after" in bound
      ? this.cache.prepare(`${select} AND position > ? ORDER BY position LIMIT ?`).all(...params, bound.after, options.limit)
      : filtered
        ? this.cache.prepare(`${select} ORDER BY position LIMIT ? OFFSET ?`).all(...params, options.limit, bound.offset)
        : this.cache.prepare(`${select} AND position >= ? ORDER BY position LIMIT ?`).all(...params, bound.offset, options.limit)) as CacheBlockRow[];
    const evidence=readProviderEvidence(this.cache,{id:conversation.cache_id,count:conversation.block_count},rows.map(row=>row.position));
    return {
      rows: rows.map((row) => ({
        conversationId,
        sourceVersionId,
        position: row.position,
        toolEvidence:evidence.get(row.position),
        type: decodeType(row.type_code),
        role: decodeRole(row.role_code),
        parentPosition: row.parent_position,
        recordOffset: row.record_offset,
        recordLength: row.record_length,
        recordOrdinal: row.record_ordinal,
        subBlockOrdinal: row.sub_block_ordinal,
        model: row.model,
        clientIntentId: row.client_intent_id,
        parserFormat: conversation.parser_format,
        parserVersion: conversation.parser_version,
        normalizationVersion: conversation.normalization_version,
        redactionEpoch: conversation.redaction_epoch,
      })),
      total,
    };
  }

  readPresentationIndex(conversationId: string, sourceVersionId: string, epochs?: ConversationSourceEpochs) {
    const generation = this.generation(conversationId, sourceVersionId, epochs);
    return generation ? readCompleteDisplayIndex(this.cache, generation) : null;
  }

  readDisplayContext(conversationId: string, sourceVersionId: string, positions: readonly number[], epochs?: ConversationSourceEpochs): DisplayContextPlan | null {
    const generation = this.generation(conversationId, sourceVersionId, epochs);
    return generation ? readDisplayContextPlan(this.cache, generation, positions) : null;
  }

  readReadingContextPositions(conversationId: string, sourceVersionId: string, positions: readonly number[], epochs?: ConversationSourceEpochs): ReadingContextEntry[] | null {
    const conversation = this.cachedConversation(conversationId, sourceVersionId, epochs);
    if (!conversation) return null;
    const rows = this.cache.prepare(`SELECT b.position,b.activity_owner,s.start,MIN(s.end,?) AS end FROM cache_blocks b
      JOIN cache_reading_scopes s ON s.cache_conversation_id=b.cache_conversation_id AND s.start=b.action_start
      WHERE b.cache_conversation_id=? AND b.position<? AND b.position IN (SELECT value FROM json_each(?)) ORDER BY b.position`)
      .all(conversation.block_count - 1, conversation.cache_id, conversation.block_count, JSON.stringify(positions)) as Array<{ position: number; activity_owner: number | null; start: number; end: number }>;
    return rows.map(row => ({ position: row.position, activity_owner: row.activity_owner, action_scope: {start: row.start, end: row.end} }));
  }

  readReadingContext(conversationId: string, sourceVersionId: string, start: number, end: number, epochs?: ConversationSourceEpochs): ReadingContextEntry[] | null {
    const conversation = this.cachedConversation(conversationId, sourceVersionId, epochs);
    if (!conversation) return null;
    const last = Math.min(end, conversation.block_count - 1);
    const rows = this.cache.prepare(`SELECT b.position, b.activity_owner, s.start, MIN(s.end, ?) AS end
      FROM cache_blocks b JOIN cache_reading_scopes s
        ON s.cache_conversation_id = b.cache_conversation_id AND s.start = b.action_start
      WHERE b.cache_conversation_id = ? AND b.position >= ? AND b.position <= ? ORDER BY b.position`)
      .all(conversation.block_count - 1, conversation.cache_id, start, last) as Array<{ position: number; activity_owner: number | null; start: number; end: number }>;
    return rows.map(row => ({ position: row.position, activity_owner: row.activity_owner, action_scope: { start: row.start, end: row.end } }));
  }

  readStructure(conversationId: string, sourceVersionId: string, epochs?: ConversationSourceEpochs): Array<{
    position: number;
    type: BlockType;
    role: Role;
    parentPosition: number | null;
    recordOffset: number;
    recordLength: number;
  }> | null {
    const conversation = this.cachedConversation(conversationId, sourceVersionId, epochs);
    if (!conversation) return null;
    const rows = this.cache.prepare(`
      SELECT position, type_code, role_code, parent_position, record_offset, record_length
        FROM cache_blocks WHERE cache_conversation_id = ? AND position < ? ORDER BY position
    `).all(conversation.cache_id, conversation.block_count) as Array<Pick<CacheBlockRow,
      "position" | "type_code" | "role_code" | "parent_position" | "record_offset" | "record_length">>;
    if (rows.length !== conversation.block_count) return null;
    return rows.map((row) => ({
      position: row.position,
      type: decodeType(row.type_code),
      role: decodeRole(row.role_code),
      parentPosition: row.parent_position,
      recordOffset: row.record_offset,
      recordLength: row.record_length,
    }));
  }

  readPosition(conversationId: string, sourceVersionId: string, position: number, epochs?: ConversationSourceEpochs): SparseConversationBlockRow | null {
    return this.readPositions(conversationId, sourceVersionId, [position], epochs)?.[0] ?? null;
  }

  /** Exact requested coordinates and their verified direct parents, from the admitted navigation snapshot. */
  readPositions(conversationId: string, sourceVersionId: string, positions: readonly number[], epochs?: ConversationSourceEpochs,
    includeParents = false): SparseConversationBlockRow[] | null {
    const conversation = this.cachedConversation(conversationId, sourceVersionId, epochs);
    if (!conversation) return null;
    const rows = this.cache.prepare(`WITH RECURSIVE requested(position) AS (
      SELECT value FROM json_each(?)
      UNION SELECT b.parent_position FROM cache_blocks b JOIN requested r ON r.position=b.position WHERE b.cache_conversation_id=? AND ? AND b.parent_position IS NOT NULL
      UNION SELECT e.origin_position FROM cache_provider_evidence e JOIN requested r ON r.position=e.position WHERE e.cache_conversation_id=? AND ? AND e.origin_position IS NOT NULL
    ) SELECT b.position,b.type_code,b.role_code,b.parent_position,b.record_offset,b.record_length,b.record_ordinal,b.sub_block_ordinal,${wordSql("b.model")} AS model,b.client_intent_id
      FROM requested r CROSS JOIN cache_blocks b ON b.cache_conversation_id=? AND b.position=r.position WHERE r.position<? ORDER BY b.position`).all(JSON.stringify([...new Set(positions)]),conversation.cache_id,includeParents?1:0,conversation.cache_id,includeParents?1:0,conversation.cache_id,conversation.block_count) as CacheBlockRow[];
    const evidence=readProviderEvidence(this.cache,{id:conversation.cache_id,count:conversation.block_count},rows.map(row=>row.position));
    return rows.map(row => ({
      conversationId,
      sourceVersionId,
      position: row.position,
      toolEvidence:evidence.get(row.position),
      type: decodeType(row.type_code),
      role: decodeRole(row.role_code),
      parentPosition: row.parent_position,
      recordOffset: row.record_offset,
      recordLength: row.record_length,
      recordOrdinal: row.record_ordinal,
      subBlockOrdinal: row.sub_block_ordinal,
      model: row.model,
      clientIntentId: row.client_intent_id,
      parserFormat: conversation.parser_format,
      parserVersion: conversation.parser_version,
      normalizationVersion: conversation.normalization_version,
      redactionEpoch: conversation.redaction_epoch,
    }));
  }

  hasCompleteConversation(
    conversationId: string,
    sourceVersionId: string,
    expectedBlockCount: number,
    epochs?: ConversationSourceEpochs,
  ): boolean {
    const conversation = this.cachedConversation(conversationId, sourceVersionId, epochs);
    return conversation?.block_count === expectedBlockCount && (!epochs || conversationSourceEpochsMatch({
      parserFormat: conversation.parser_format,
      parserVersion: conversation.parser_version,
      normalizationVersion: conversation.normalization_version,
      redactionEpoch: conversation.redaction_epoch,
    }, epochs));
  }

  blockCount(conversationId: string, sourceVersionId: string, epochs?: ConversationSourceEpochs): number | null {
    return this.cachedConversation(conversationId, sourceVersionId, epochs)?.block_count ?? null;
  }

  turnPosition(
    conversationId: string,
    sourceVersionId: string,
    position: number,
    epochs?: ConversationSourceEpochs,
  ): number | null {
    const conversation = this.cachedConversation(conversationId, sourceVersionId, epochs);
    if (!conversation) return null;
    const userType = blockTypeCode("user_message");
    const target = position < conversation.block_count ? this.cache.prepare(`
      SELECT type_code FROM cache_blocks
       WHERE cache_conversation_id = ? AND position = ?
    `).get(conversation.cache_id, position) as { type_code: number } | undefined : undefined;
    if (!target) return null;
    if (target.type_code === userType) return position;
    const previousUser = this.cache.prepare(`
      SELECT MAX(position) AS position FROM cache_blocks
       WHERE cache_conversation_id = ? AND position <= ? AND type_code = ?
    `).get(conversation.cache_id, position, userType) as { position: number | null };
    return (this.cache.prepare(`
      SELECT MIN(position) AS position FROM cache_blocks
       WHERE cache_conversation_id = ? AND position <= ? AND position > ?
         AND type_code != ?
    `).get(
      conversation.cache_id,
      position,
      previousUser.position ?? -1,
      userType,
    ) as { position: number | null }).position ?? position;
  }

  /** First block that must be materialized to show the target's complete turn. */
  turnWindowStart(
    conversationId: string,
    sourceVersionId: string,
    position: number,
    epochs?: ConversationSourceEpochs,
  ): number | null {
    const conversation = this.cachedConversation(conversationId, sourceVersionId, epochs);
    if (!conversation) return null;
    const userType = blockTypeCode("user_message");
    const target = position < conversation.block_count ? this.cache.prepare(`
      SELECT type_code FROM cache_blocks
       WHERE cache_conversation_id = ? AND position = ?
    `).get(conversation.cache_id, position) as { type_code: number } | undefined : undefined;
    if (!target) return null;
    if (target.type_code === userType) return position;
    const previousUser = this.cache.prepare(`
      SELECT MAX(position) AS position FROM cache_blocks
       WHERE cache_conversation_id = ? AND position <= ? AND type_code = ?
    `).get(conversation.cache_id, position, userType) as { position: number | null };
    if (previousUser.position !== null) return previousUser.position;
    return (this.cache.prepare(`
      SELECT MIN(position) AS position FROM cache_blocks
       WHERE cache_conversation_id = ? AND position <= ?
    `).get(conversation.cache_id, position) as { position: number | null }).position;
  }

  /** The call that opened a still-open Codex exec cell, as of `sourceVersionId`. */
  findCellPosition(conversationId: string, cellId: string, sourceVersionId: string, epochs: ConversationSourceEpochs): number | null {
    const conversation = this.cachedConversation(conversationId, sourceVersionId, epochs);
    if (!conversation) return null;
    return (this.cache.prepare("SELECT position FROM cache_tool_links WHERE cache_conversation_id = ? AND tool_key = ? AND position < ?")
      .get(conversation.cache_id, cellKey(cellId), conversation.block_count) as { position: number } | undefined)?.position ?? null;
  }

  /** The user message awaiting its client intent event as of `sourceVersionId`. */
  /** The parser state the version's records leave in effect. */
  carry(conversationId: string, sourceVersionId: string, epochs: ConversationSourceEpochs): ParserCarry | null {
    const conversation = this.cachedConversation(conversationId, sourceVersionId, epochs);
    return conversation ? this.versionResume(conversation.cache_id, sourceVersionId).carry : null;
  }

  findToolPosition(conversationId: string, toolId: string, sourceVersionId?: string, epochs?: ConversationSourceEpochs): number | null {
    const conversation = sourceVersionId ? this.cachedConversation(conversationId, sourceVersionId, epochs) : this.cache.prepare(`
      SELECT c.cache_id, MAX(v.block_count) AS block_count FROM cache_conversations c JOIN cache_versions v ON v.cache_conversation_id = c.cache_id
       WHERE c.conversation_id = ? AND c.ready = 1 GROUP BY c.cache_id ORDER BY c.cache_id DESC LIMIT 1`,
    ).get(conversationId) as { cache_id: number; block_count: number } | undefined;
    if (!conversation) return null;
    return (this.cache.prepare(`
      SELECT position FROM cache_tool_links
       WHERE cache_conversation_id = ? AND tool_key = ? AND position < ?
    `).get(conversation.cache_id, toolKey(toolId), conversation.block_count) as { position: number } | undefined)?.position ?? null;
  }

  stats(): { conversations: number; blocks: number; fileBytes: number | null } {
    const conversations = (this.cache.prepare("SELECT COUNT(*) AS count FROM cache_conversations WHERE ready = 1")
      .get() as { count: number }).count;
    const blocks = (this.cache.prepare("SELECT COUNT(*) AS count FROM cache_blocks")
      .get() as { count: number }).count;
    const fileBytes = this.cachePath === ":memory:" || !fs.existsSync(this.cachePath)
      ? null
      : fs.statSync(this.cachePath).size;
    return { conversations, blocks, fileBytes };
  }
}

const services = new WeakMap<Db, ConversationStructureCache>();

export function getConversationStructureCache(db: Db): ConversationStructureCache {
  const existing = services.get(db);
  if (existing) return existing;
  const service = new ConversationStructureCache(db);
  services.set(db, service);
  return service;
}

/** Exact ready generations only; projection and prefix copies share the ownership manifest. */
export async function projectConversationCache(sourcePath:string,destinationPath:string,manifests:readonly SourceManifestRow[],options:{signal?:AbortSignal;maxBytes?:number;batchSize?:number;cooperate?:()=>Promise<void>}={}):Promise<{generations:number;rows:number}> {
  if(path.resolve(sourcePath)===path.resolve(destinationPath))throw new Error('Cache projection requires a distinct destination');
  const source=new ConversationStructureCache(undefined,{cachePath:sourcePath,readonly:true});
  const suffix=`.v${CONVERSATION_STRUCTURE_CACHE_VERSION}`;
  const destination=new ConversationStructureCache(undefined,{cachePath:destinationPath.endsWith(suffix)?destinationPath.slice(0,-suffix.length):destinationPath});
  try{return await source.projectGenerationsTo(destination,manifests,options);}finally{destination.close();source.close();}
}

/** Applies the retention rule to the ledger's structure cache: its current source versions are retained. */
export function sweepConversationStructureCache(db: Db, options: { now?: number } = {}): { versions: number; lineages: number } {
  const current = db.prepare(`SELECT conversation_id, current_version_id, parser_format, parser_version, normalization_version, redaction_epoch
    FROM conversation_sources WHERE current_version_id IS NOT NULL`).all() as Array<SourceManifestRow & { current_version_id: string }>;
  return getConversationStructureCache(db).sweep(current.map(row => ({ conversationId: row.conversation_id, sourceVersionId: row.current_version_id, epochs: epochsOf(row) })), options);
}

/** Keeps exactly `manifests` in the cache file at `cachePath`, with no window for superseded versions. */
export function retainConversationCacheVersions(cachePath: string, manifests: readonly SourceManifestRow[]): { conversations: number; blocks: number } {
  const suffix = `.v${CONVERSATION_STRUCTURE_CACHE_VERSION}`;
  const cache = new ConversationStructureCache(undefined, { cachePath: cachePath.endsWith(suffix) ? cachePath.slice(0, -suffix.length) : cachePath });
  try {
    cache.sweep(manifests.map(manifest => ({ conversationId: manifest.conversation_id, sourceVersionId: manifest.source_version_id, epochs: epochsOf(manifest), blockCount: manifest.block_count })), { windowMs: 0 });
    const { conversations, blocks } = cache.stats();
    return { conversations, blocks };
  } finally { cache.close(); }
}
export { CONVERSATION_CACHE_FORMAT } from './index-storage.js';
