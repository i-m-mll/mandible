import { createHash } from 'node:crypto';
import SqliteDatabase from '../sqlite.js';
import { CONVERSATION_STRUCTURE_CACHE_VERSION } from './structure-cache-path.js';
import type { KeyRecipeRow } from './index-keys.js';

/** One readable prefix of a lineage: generation-owned rows at `position < count` belong to it. */
export type CacheGeneration = { id: number; count: number };

const generation = 'cache_conversation_id INTEGER NOT NULL REFERENCES cache_conversations(cache_id) ON DELETE CASCADE';
const recipe = `recipe INTEGER NOT NULL, scope_id INTEGER, item_kind INTEGER, basis INTEGER, native_id INTEGER, native_turn INTEGER, content_index INTEGER, record_ordinal INTEGER, prefix TEXT, suffix TEXT`;

type OwnedTable = {
  /** Column bounded by a version's block count, or null for catalogs shared by every prefix. */
  position: string | null;
  /** Columns holding `cache_dictionary` codes, which differ between cache files. */
  words: readonly string[];
};
const RECIPE_WORDS = ['item_kind', 'basis'] as const;

export const CONVERSATION_CACHE_FORMAT = {
  version: CONVERSATION_STRUCTURE_CACHE_VERSION,
  tables: {
    cache_versions: { position: null, words: ['carry_model'] },
    cache_native_ids: { position: null, words: [] },
    cache_native_scopes: { position: null, words: [] },
    cache_blocks: { position: 'position', words: ['model'] },
    cache_reading_scopes: { position: 'start', words: [] },
    cache_tool_links: { position: 'position', words: [] },
    cache_position_identities: { position: 'position', words: RECIPE_WORDS },
    cache_display_fragments: { position: 'position', words: ['status', 'tool_name', 'tool_kind'] },
    cache_display_aliases: { position: 'position', words: [] },
    cache_fragment_disclosures: { position: 'position', words: RECIPE_WORDS },
    cache_fragment_operations: { position: 'position', words: ['operation', 'native_name'] },
    cache_operation_targets: { position: 'position', words: [] },
    cache_execution_steps: { position: 'position', words: [] },
    cache_provider_evidence: { position: 'position', words: [] },
  } satisfies Record<string, OwnedTable>,
  schema: `
    CREATE TABLE cache_meta (key TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE cache_dictionary (code INTEGER PRIMARY KEY,value TEXT NOT NULL UNIQUE);
    CREATE TABLE cache_conversations (
      cache_id INTEGER PRIMARY KEY AUTOINCREMENT,conversation_id TEXT NOT NULL,
      parser_format TEXT NOT NULL,parser_version TEXT NOT NULL,normalization_version TEXT NOT NULL,redaction_epoch INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,ready INTEGER NOT NULL DEFAULT 0 CHECK(ready IN (0,1)));
    CREATE INDEX idx_cache_lineages ON cache_conversations(conversation_id);
    CREATE TABLE cache_versions (${generation},source_version_id TEXT NOT NULL,block_count INTEGER NOT NULL,superseded_at INTEGER,
      resume_position INTEGER NOT NULL CHECK(resume_position BETWEEN 0 AND block_count),resume_turn INTEGER,awaiting_intent INTEGER,carry_model INTEGER,
      PRIMARY KEY(cache_conversation_id,source_version_id)) WITHOUT ROWID;
    CREATE INDEX idx_cache_versions ON cache_versions(source_version_id);
    CREATE TABLE cache_native_ids (${generation},id INTEGER NOT NULL,value TEXT NOT NULL,PRIMARY KEY(cache_conversation_id,id)) WITHOUT ROWID;
    CREATE TABLE cache_blocks (${generation}, position INTEGER NOT NULL,type_code INTEGER NOT NULL CHECK(type_code BETWEEN 0 AND 7),
      role_code INTEGER NOT NULL CHECK(role_code BETWEEN 0 AND 3),parent_position INTEGER,record_offset INTEGER NOT NULL,record_length INTEGER NOT NULL,
      record_ordinal INTEGER NOT NULL,sub_block_ordinal INTEGER NOT NULL,model INTEGER,client_intent_id TEXT,activity_owner INTEGER,action_start INTEGER NOT NULL,
      revision BLOB CHECK(revision IS NULL OR length(revision)=32),turn_id INTEGER,response_class INTEGER CHECK(response_class BETWEEN 0 AND 2),usage_key INTEGER,usage_input INTEGER,usage_output INTEGER,
      PRIMARY KEY(cache_conversation_id,position)) WITHOUT ROWID;
    CREATE TABLE cache_reading_scopes (${generation},start INTEGER NOT NULL,end INTEGER NOT NULL,PRIMARY KEY(cache_conversation_id,start)) WITHOUT ROWID;
    CREATE TABLE cache_tool_links (${generation},tool_key BLOB NOT NULL,position INTEGER NOT NULL,PRIMARY KEY(cache_conversation_id,tool_key)) WITHOUT ROWID;
    CREATE TABLE cache_native_scopes (${generation},scope_id INTEGER NOT NULL,provider TEXT NOT NULL,session_id TEXT NOT NULL,PRIMARY KEY(cache_conversation_id,scope_id),UNIQUE(cache_conversation_id,provider,session_id)) WITHOUT ROWID;
    CREATE TABLE cache_position_identities (${generation},position INTEGER NOT NULL,kind INTEGER NOT NULL CHECK(kind BETWEEN 0 AND 2),ordinal INTEGER NOT NULL,${recipe},PRIMARY KEY(cache_conversation_id,position,kind,ordinal)) WITHOUT ROWID;
    CREATE TABLE cache_display_fragments (${generation},position INTEGER NOT NULL,part_kind INTEGER NOT NULL CHECK(part_kind BETWEEN 0 AND 3),part_ordinal INTEGER NOT NULL,
      ordinal INTEGER NOT NULL,kind INTEGER NOT NULL CHECK(kind IN (0,1)),run_position INTEGER,run_kind INTEGER,run_ordinal INTEGER,
      activity_kind INTEGER CHECK(activity_kind BETWEEN 0 AND 4),activity_subtype INTEGER,severity INTEGER,outcome INTEGER,status INTEGER,tool_name INTEGER,tool_kind INTEGER,turn_id INTEGER,
      flags INTEGER NOT NULL,reasoning_equivalence BLOB CHECK(reasoning_equivalence IS NULL OR (length(reasoning_equivalence) BETWEEN 67 AND 8227 AND (length(reasoning_equivalence)-35)%32=0 AND hex(substr(reasoning_equivalence,1,1))='01')),execution_kind INTEGER CHECK(execution_kind IN (0,1)),execution_count INTEGER,
      PRIMARY KEY(cache_conversation_id,position,part_kind,part_ordinal)) WITHOUT ROWID;
    CREATE INDEX idx_display_runs ON cache_display_fragments(cache_conversation_id,run_position,run_kind,run_ordinal,position,ordinal);
    CREATE TABLE cache_display_aliases (${generation},position INTEGER NOT NULL,owner_position INTEGER NOT NULL,owner_kind INTEGER NOT NULL,owner_ordinal INTEGER NOT NULL,
      PRIMARY KEY(cache_conversation_id,position)) WITHOUT ROWID;
    CREATE TABLE cache_fragment_disclosures (${generation},position INTEGER NOT NULL,part_kind INTEGER NOT NULL,part_ordinal INTEGER NOT NULL,kind INTEGER NOT NULL CHECK(kind BETWEEN 0 AND 2),ordinal INTEGER NOT NULL,turn_id INTEGER,${recipe},PRIMARY KEY(cache_conversation_id,position,part_kind,part_ordinal,kind,ordinal)) WITHOUT ROWID;
    CREATE TABLE cache_fragment_operations (${generation},position INTEGER NOT NULL,part_kind INTEGER NOT NULL,part_ordinal INTEGER NOT NULL,
      ordinal INTEGER NOT NULL,parent_ordinal INTEGER,operation INTEGER NOT NULL,native_name INTEGER,subject TEXT,
      execution_state INTEGER NOT NULL CHECK(execution_state BETWEEN 0 AND 4),execution_provenance INTEGER NOT NULL CHECK(execution_provenance BETWEEN 0 AND 3),
      payload_state INTEGER NOT NULL CHECK(payload_state IN(0,1)),result_attribution INTEGER NOT NULL CHECK(result_attribution IN(0,1)),elapsed_seconds REAL,timing_scope INTEGER CHECK(timing_scope IN(0,1)),report_kind INTEGER CHECK(report_kind IN(0,1)),
      PRIMARY KEY(cache_conversation_id,position,part_kind,part_ordinal,ordinal)) WITHOUT ROWID;
    CREATE TABLE cache_operation_targets (${generation},position INTEGER NOT NULL,part_kind INTEGER NOT NULL,part_ordinal INTEGER NOT NULL,
      operation_ordinal INTEGER NOT NULL,ordinal INTEGER NOT NULL,kind INTEGER NOT NULL CHECK(kind BETWEEN 0 AND 2),scope_id INTEGER,native_id INTEGER,label_hint TEXT,
      PRIMARY KEY(cache_conversation_id,position,part_kind,part_ordinal,operation_ordinal,ordinal)) WITHOUT ROWID;
    CREATE TABLE cache_provider_evidence (${generation},position INTEGER NOT NULL,
      execution_state INTEGER CHECK(execution_state BETWEEN 0 AND 4),execution_provenance INTEGER CHECK(execution_provenance BETWEEN 0 AND 3),
      frame_start INTEGER,frame_end INTEGER,frame_state INTEGER CHECK(frame_state BETWEEN 0 AND 2),frame_cell TEXT,frame_seconds REAL,
      origin_session TEXT,origin_tool TEXT,origin_turn TEXT,origin_position INTEGER,origin_record INTEGER,origin_sub_block INTEGER,
      PRIMARY KEY(cache_conversation_id,position)) WITHOUT ROWID;
    CREATE TABLE cache_execution_steps (${generation},position INTEGER NOT NULL,part_kind INTEGER NOT NULL,part_ordinal INTEGER NOT NULL,ordinal INTEGER NOT NULL,shell TEXT,forwarding INTEGER NOT NULL CHECK(forwarding BETWEEN 0 AND 2),PRIMARY KEY(cache_conversation_id,position,part_kind,part_ordinal,ordinal)) WITHOUT ROWID;
  `,
};
export type ConversationCacheTable = keyof typeof CONVERSATION_CACHE_FORMAT.tables;
export const CONVERSATION_CACHE_TABLES = Object.keys(CONVERSATION_CACHE_FORMAT.tables) as ConversationCacheTable[];

/** Decodes a `cache_dictionary` code column in SQL. */
export const wordSql = (column: string): string => `(SELECT value FROM cache_dictionary WHERE code=${column})`;
/** Decodes a `cache_native_ids` reference column of `alias` in SQL. */
export const nativeSql = (alias: string, column: string): string =>
  `(SELECT value FROM cache_native_ids WHERE cache_conversation_id=${alias}.cache_conversation_id AND id=${alias}.${column})`;
/** Recipe columns of `alias` as stored; `CacheDecoder.recipe` turns a row of them into a `KeyRecipeRow`. */
export const recipeColumns = (alias: string): string =>
  `${alias}.recipe,${alias}.scope_id,${alias}.item_kind,${alias}.basis,${alias}.native_id,${alias}.native_turn,`
  + `${alias}.content_index,${alias}.record_ordinal,${alias}.prefix,${alias}.suffix`;
export type StoredRecipe = Omit<KeyRecipeRow, 'item_kind' | 'basis' | 'native_id' | 'native_turn'>
  & { item_kind: number | null; basis: number | null; native_id: NativeId | null; native_turn: NativeId | null };
type NativeId = number | bigint;

const dictionaryValues = new WeakMap<SqliteDatabase, Map<number, string>>();

/**
 * Decodes dictionary codes and one generation's native ids. Bulk reads decode here rather than through
 * `wordSql`/`nativeSql`, whose per-column subqueries cost a third of a complete display-index read.
 */
export function cacheDecoder(db: SqliteDatabase, generationId: number) {
  let natives: Map<NativeId, string> | undefined;
  const nativeValue = db.statement('SELECT value FROM cache_native_ids WHERE cache_conversation_id=? AND id=?');
  const missing = (what: string) => new Error(`Missing conversation cache ${what}`);
  const decoder = {
    word(code: number | null): string | null {
      if (code === null) return null;
      let value = dictionaryValues.get(db)?.get(code);
      if (value === undefined) {
        // Writers add words, so a code newer than the loaded dictionary reloads it.
        const words = new Map((db.statement('SELECT code,value FROM cache_dictionary').all() as Array<{ code: number; value: string }>).map(row => [row.code, row.value]));
        dictionaryValues.set(db, words);
        value = words.get(code);
        if (value === undefined) throw missing('dictionary code');
      }
      return value;
    },
    native(id: NativeId | null): string | null {
      if (id === null) return null;
      let value = natives?.get(id);
      if (value === undefined) {
        value = (nativeValue.get(generationId, id) as { value: string } | undefined)?.value;
        if (value === undefined) throw missing('native id');
        (natives ??= new Map()).set(id, value);
      }
      return value;
    },
    /** Loads every native id of the generation at once, for a read that decodes most of them. */
    preload() {
      natives = new Map((db.statement('SELECT id,value FROM cache_native_ids WHERE cache_conversation_id=?').all(generationId) as Array<{ id: NativeId; value: string }>).map(row => [row.id, row.value]));
      return decoder;
    },
    recipe<Row extends StoredRecipe>(row: Row): Omit<Row, keyof StoredRecipe> & KeyRecipeRow {
      return { ...row, item_kind: decoder.word(row.item_kind), basis: decoder.word(row.basis), native_id: decoder.native(row.native_id), native_turn: decoder.native(row.native_turn) };
    },
  };
  return decoder;
}
export type CacheDecoder = ReturnType<typeof cacheDecoder>;

/** The first 8 bytes of the value's SHA-256: generation-stable, so an append never reads the id table. */
export function nativeIdKey(value: string): bigint {
  return createHash('sha256').update(value).digest().readBigInt64BE(0);
}

const dictionaries = new WeakMap<SqliteDatabase, Map<string, number>>();

/** Encodes dictionary words and native ids for one generation's writes. */
export function cacheEncoder(db: SqliteDatabase, generationId: number) {
  let words = dictionaries.get(db);
  if (!words) dictionaries.set(db, words = new Map());
  const insertWord = db.prepare('INSERT INTO cache_dictionary(value) VALUES(?) ON CONFLICT(value) DO NOTHING');
  const selectWord = db.prepare('SELECT code FROM cache_dictionary WHERE value=?');
  // A conflicting row with a different value is a hash collision; nulling its key makes SQLite refuse the write.
  const insertNative = db.prepare(`INSERT INTO cache_native_ids(cache_conversation_id,id,value) VALUES(?,?,?)
    ON CONFLICT(cache_conversation_id,id) DO UPDATE SET id=NULL WHERE value IS NOT excluded.value`);
  const natives = new Map<string, bigint>();
  const pending = new Map<string, number>();
  return {
    word(value: string | null | undefined): number | null {
      if (value === null || value === undefined) return null;
      let code = words!.get(value) ?? pending.get(value);
      if (code === undefined) {
        insertWord.run(value);
        const inserted = code = (selectWord.get(value) as { code: number }).code;
        pending.set(value, inserted);
        // A rolled-back insert frees its code for reuse, so only a committed code may outlive this transaction.
        db.afterCommit(() => words!.set(value, inserted));
      }
      return code;
    },
    native(value: string | null | undefined): bigint | null {
      if (value === null || value === undefined) return null;
      let id = natives.get(value);
      if (id === undefined) {
        id = nativeIdKey(value);
        try { insertNative.run(generationId, id, value); }
        catch (error) { throw new Error('Conversation cache native id collision', { cause: error }); }
        natives.set(value, id);
      }
      return id;
    },
  };
}
export type CacheEncoder = ReturnType<typeof cacheEncoder>;

export const conversationCacheSchemaIdentity=createHash('sha256').update(CONVERSATION_CACHE_FORMAT.schema.replace(/\s+/g,' ').trim()).digest('hex');
let columnInventory:ReadonlyMap<string,string>|undefined;
export function validateConversationCacheColumns(db:SqliteDatabase):void {
  const signature=(database:SqliteDatabase,table:string)=>JSON.stringify(database.prepare(`PRAGMA table_info(${table})`).all());
  if(!columnInventory){const reference=new SqliteDatabase(':memory:');try{reference.exec(CONVERSATION_CACHE_FORMAT.schema);columnInventory=new Map(['cache_meta','cache_dictionary','cache_conversations',...CONVERSATION_CACHE_TABLES].map(table=>[table,signature(reference,table)]));}finally{reference.close();}}
  for(const [table,expected] of columnInventory)if(signature(db,table)!==expected)throw new Error('Conversation cache column contract mismatch');
}
