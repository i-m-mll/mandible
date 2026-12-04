import { useMutation, useQuery } from '@tanstack/react-query';
import { getEntityTags, getTagVocabulary, setEntityTags, type EntityTagState } from '../../api';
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
      <ChoiceDropdown filter label="Tags" prompt="Add tag" value={own} choices={choices} disabled={!state.data}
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
