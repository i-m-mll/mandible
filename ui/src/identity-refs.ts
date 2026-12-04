import { stripTypedRefKind, type TypedRefKind } from '../../src/typed-refs';
import { displayResourceRef } from './resource-refs';
import { shortRouteId } from './routing';

const FULL_UUID_SEGMENT_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const LONG_HEX_SEGMENT_RE = /[0-9a-f]{12,64}/gi;
const TYPED_ARTIFACT_HEX_REF_RE = /^(artifact(?:-series|-version|-blob)?):([0-9a-f]+)((?:[@#].*)?)$/i;

/**
 * Default user-facing form for an exact identity authority.
 *
 * Typed resource refs retain their semantic prefix. Other UUID and digest
 * segments are compacted without changing surrounding project/type context.
 * Callers still keep the exact input for API mutations and persisted state.
 */
export function shortIdentityRef(ref: string): string {
  const trimmed = ref.trim();
  if (!trimmed) return trimmed;

  const typedArtifact = TYPED_ARTIFACT_HEX_REF_RE.exec(trimmed);
  if (typedArtifact) {
    const [, scheme, id, suffix] = typedArtifact;
    // Canonical artifact authorities are 32+ hex characters. Shorter values
    // are already server-projected ambiguity-safe refs and must not be sliced
    // again, because their extra prefix characters may disambiguate a clash.
    return id.length >= 32
      ? `${scheme.toLowerCase()}:${id.slice(0, 7).toLowerCase()}${suffix}`
      : trimmed;
  }

  const resourceDisplay = displayResourceRef(trimmed);
  if (resourceDisplay !== trimmed) return resourceDisplay;

  return trimmed
    .replace(FULL_UUID_SEGMENT_RE, (segment) => segment.slice(0, 8).toLowerCase())
    .replace(LONG_HEX_SEGMENT_RE, (segment) => segment.slice(0, 7).toLowerCase());
}

const AGENT_REF_RE = /^agent:[a-z]+:(?:[^:]*:)?([^:]+)$/;
const ARTIFACT_HEX_ID_RE = /^([0-9a-f]+)((?:[@#].*)?)$/i;
const LONG_HEX_ID_RE = /^[0-9a-f]{12,}$/i;

/** An entity, by its kind and its id or short id. */
export type EntityRef = { kind: TypedRefKind; id: string };

/**
 * The typed short reference to an entity, `<kind>:<short id>`: what the app shows and copies for it. An issue's id is
 * `<project>/<id>`; an id may already carry its kind.
 */
export function typedRef({ kind, id }: EntityRef): string {
  const bare = stripTypedRefKind(kind, id);
  // A session's agent ref ends with its executing agent's id, which session refs resolve.
  const agent = kind === 'session' ? AGENT_REF_RE.exec(bare) : null;
  if (agent) return `${kind}:${shortRouteId(decodeURIComponent(agent[1]))}`;
  if (!kind.startsWith('artifact')) return `${kind}:${LONG_HEX_ID_RE.test(bare) ? bare.slice(0, 7).toLowerCase() : shortRouteId(bare)}`;
  const hex = ARTIFACT_HEX_ID_RE.exec(bare);
  // Canonical artifact authorities are 32+ hex characters; shorter ones are server-projected ambiguity-safe refs.
  return hex && hex[1].length >= 32 ? `${kind}:${hex[1].slice(0, 7).toLowerCase()}${hex[2]}` : `${kind}:${bare}`;
}
