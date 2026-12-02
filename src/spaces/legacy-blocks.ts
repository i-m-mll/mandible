
import { parseJsonObjectStrict } from "../row-coerce.js";
import type { BlockType } from "./serialize.js";
import type { SpaceBlockRecord } from "./document-source.js";

export interface SpaceBlockRow {
  id: string;
  space_id: string;
  parent_id: string | null;
  block_type: BlockType;
  item_id: string | null;
  item_snapshot_json: string | null;
  sort_key: string;
  markdown: string;
  metadata_json: string;
  created_at: number;
  updated_at: number;
}

export function legacyBlockRecord(row: SpaceBlockRow): SpaceBlockRecord {
  return {
    id: row.id,
    space_id: row.space_id,
    parent_id: row.parent_id,
    block_type: row.block_type,
    item_id: row.item_id,
    item_snapshot: row.item_snapshot_json === null ? null : parseJsonObjectStrict(row.item_snapshot_json),
    sort_key: row.sort_key,
    markdown: row.markdown,
    metadata: parseJsonObjectStrict(row.metadata_json),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}
