import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { getEntityTags, getTagVocabulary, mergeTags, setEntityTags, type EntityTagState } from '../../api';
import type { SubmenuCommand } from '../../commands';
import { shortIdentityRef } from '../../identity-refs';
import { queryClient } from '../../query/client';
import { tagKeys } from '../../query/tags';
import { ChoiceDropdown, type Choice } from './ChoiceDropdown';
import { DetailPaneNotice } from './DetailPaneNotice';
import './EntityTagsEditor.css';

/**
 * One entity's tags: its own as removable chips, those it inherits as muted chips whose tip names their source, and an
 * input that completes from every existing tag and accepts a new one. `entity` is any ref of a taggable kind,
 * `<kind>:<id>`.
 */
export function EntityTagsEditor({ entity }: { entity: string }): JSX.Element {
  const state = useQuery({ queryKey: tagKeys.entity(entity), queryFn: ({ signal }) => getEntityTags(entity, signal) }, queryClient);
  const vocabulary = useQuery({ queryKey: tagKeys.vocabulary, queryFn: ({ signal }) => getTagVocabulary(signal) }, queryClient);
  const write = useMutation({
    mutationFn: ({ tag, present }: { tag: string; present: boolean }) => setEntityTags(entity, [tag], present),
    onSuccess: (next) => {
      queryClient.setQueryData<EntityTagState>(tagKeys.entity(entity), next);
      void queryClient.invalidateQueries({ queryKey: tagKeys.vocabulary });
    },
  }, queryClient);
  const own: readonly string[] = state.data?.own ?? [];
  const inherited = state.data?.inherited ?? [];
  const fixed = new Set(inherited.map(({ tag }) => tag));
  const choices: Choice[] = (vocabulary.data?.tags ?? [])
    .filter(({ tag }) => !fixed.has(tag))
    .map(({ tag, count }) => ({ value: tag, label: tag, state: count }));
  const error = state.error ?? vocabulary.error ?? write.error;
  return (
    <div className="entity-tags-editor">
      {error && <DetailPaneNotice severity="error" density="compact" placement="inline">{error.message}</DetailPaneNotice>}
      <ChoiceDropdown filter label="Tags" prompt="Add tag" value={own} choices={choices}
        locked={inherited.map(({ tag, from }) => ({
          value: tag,
          tip: `Inherited from ${from.map(source => shortIdentityRef(`${source.kind}:${source.id}`)).join(', ')}`,
        }))}
        onChange={tag => write.mutate({ tag, present: !own.includes(tag) })}
        create={tag => write.mutate({ tag, present: true })} />
    </div>
  );
}

/** The row menu entry that opens `entity`'s tag editor beside it. */
export function tagsCommand(entity: string): SubmenuCommand {
  return { id: `tags:${entity}`, title: 'Tags', submenu: { panel: <EntityTagsEditor entity={entity} /> } };
}

function useTagMerge(from: string, onMerged: (into: string) => void) {
  return useMutation({
    mutationFn: (into: string) => mergeTags(from, into),
    onSuccess: (merged) => {
      void queryClient.invalidateQueries({ queryKey: tagKeys.all });
      onMerged(merged.into);
    },
  }, queryClient);
}

function TagMergeChoice({ from, onMerged }: { from: string; onMerged: (into: string) => void }): JSX.Element {
  const vocabulary = useQuery({ queryKey: tagKeys.vocabulary, queryFn: ({ signal }) => getTagVocabulary(signal) }, queryClient);
  const merge = useTagMerge(from, onMerged);
  const choices: Choice[] = (vocabulary.data?.tags ?? [])
    .filter(({ tag }) => tag !== from)
    .map(({ tag, count }) => ({ value: tag, label: tag, state: count }));
  const error = vocabulary.error ?? merge.error;
  return (
    <div className="tag-merge-panel">
      {error && <DetailPaneNotice severity="error" density="compact" placement="inline">{error.message}</DetailPaneNotice>}
      <ChoiceDropdown filter label={`Merge ${from} into`} prompt="Tag" value="" choices={choices}
        disabled={merge.isPending} onChange={(into) => merge.mutate(into)} />
    </div>
  );
}

function TagRename({ from, onMerged }: { from: string; onMerged: (into: string) => void }): JSX.Element {
  const [name, setName] = useState(from);
  const merge = useTagMerge(from, onMerged);
  return (
    <form className="tag-merge-panel" onSubmit={(event) => {
      event.preventDefault();
      if (name.trim()) merge.mutate(name);
    }}>
      {merge.error && <DetailPaneNotice severity="error" density="compact" placement="inline">{merge.error.message}</DetailPaneNotice>}
      <div className="choice-dropdown__field">
        <input className="choice-dropdown__input" type="text" aria-label={`Rename ${from}`} value={name}
          autoComplete="off" spellCheck={false} disabled={merge.isPending}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => setName(event.currentTarget.value)} />
      </div>
    </form>
  );
}

/**
 * A tag group's Merge into, a choice of the existing tags, and Rename, a new name; both merge `tag` into the other
 * tag, which Rename may create. `onMerged` receives the tag it went into.
 */
export function tagGroupCommands(tag: string, onMerged: (into: string) => void): SubmenuCommand[] {
  return [
    { id: `tags.merge:${tag}`, title: 'Merge into', label: `Merge ${tag} into`, submenu: { panel: <TagMergeChoice from={tag} onMerged={onMerged} /> } },
    { id: `tags.rename:${tag}`, title: 'Rename', label: `Rename ${tag}`, submenu: { panel: <TagRename from={tag} onMerged={onMerged} /> } },
  ];
}
