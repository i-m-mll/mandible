import { useEffect, useId, useState } from 'react';

import { getProtectedBranches, setProtectedBranches } from '../../api';
import { Icon } from '../../components/icons/Icon';
import { appTip } from '../../components/shared/AppHoverTips';
import { DetailPaneIconAction } from '../../components/shared/DetailPaneIconAction';
import { DetailPaneModal } from '../../components/shared/DetailPaneModal';
import { DetailPaneNotice } from '../../components/shared/DetailPaneNotice';
import { ReferenceRow } from '../../components/shared/GroupedReferenceList';
import { repoTitle, type Repo, type RepoBranch } from './projects-model';

type Saved = { kind: 'loading' } | { kind: 'loaded'; branches: readonly string[]; notInEffect: readonly string[] } | { kind: 'failed'; error: string };

const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));
const sameSet = (left: ReadonlySet<string>, right: readonly string[]) => left.size === right.length && right.every((name) => left.has(name));

/**
 * Chooses which of a project's branches only signed merges may move. Saving is an operator-signed change: the request
 * stays open until Touch ID settles it, and a refusal leaves the dialog open with the daemon's reason.
 */
export function ProtectedBranchesDialog({ repo, branches, onClose }: {
  repo: Repo;
  branches: readonly RepoBranch[];
  onClose(): void;
}): JSX.Element {
  const titleId = useId();
  const listId = useId();
  const [saved, setSaved] = useState<Saved>({ kind: 'loading' });
  const [checked, setChecked] = useState<ReadonlySet<string>>(() => new Set());
  const [added, setAdded] = useState<readonly string[]>([]);
  const [entry, setEntry] = useState('');
  const [signing, setSigning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    getProtectedBranches(repo.id, repo.root).then(
      ({ branches: names, notInEffect }) => {
        if (!live) return;
        setSaved({ kind: 'loaded', branches: names, notInEffect });
        setChecked(new Set(names));
      },
      (cause) => { if (live) setSaved({ kind: 'failed', error: message(cause) }); },
    );
    return () => { live = false; };
  }, [repo.id, repo.root]);

  const savedNames = saved.kind === 'loaded' ? saved.branches : [];
  const notInEffect = (branch: string) => saved.kind === 'loaded' && saved.notInEffect.includes(branch);
  const rows = [...new Set([...savedNames, ...added, ...repo.default_branch ? [repo.default_branch] : []])].sort();
  const suggestions = branches.map((branch) => branch.branch).filter((name) => !rows.includes(name)).sort();
  const name = entry.trim();
  const editable = saved.kind === 'loaded' && !signing;
  const changed = saved.kind === 'loaded' && !sameSet(checked, saved.branches);

  const toggle = (branch: string) => setChecked((current) => {
    const next = new Set(current);
    if (!next.delete(branch)) next.add(branch);
    return next;
  });
  const add = () => {
    if (!name) return;
    setAdded((current) => (current.includes(name) ? current : [...current, name]));
    setChecked((current) => new Set(current).add(name));
    setEntry('');
  };
  const save = async (branches: readonly string[]) => {
    setSigning(true);
    setError(null);
    try {
      await setProtectedBranches(repo.id, [...branches].sort(), repo.root);
      onClose();
    } catch (cause) {
      setError(message(cause));
      setSigning(false);
    }
  };

  return (
    <DetailPaneModal
      open
      onClose={() => { if (!signing) onClose(); }}
      titleId={titleId}
      title={`Protected branches of ${repoTitle(repo)}`}
      closeLabel="Close protected branches"
      panelClassName="projects-overview__dialog"
    >
      <form
        className="projects-overview__dialog-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (editable && changed) void save([...checked]);
        }}
      >
        {saved.kind === 'failed' ? <DetailPaneNotice severity="error" density="compact" placement="inline">{saved.error}</DetailPaneNotice> : null}
        {saved.kind === 'loaded' ? (
          <>
            <div className="projects-overview__dialog-list">
              {rows.map((branch) => (
                <ReferenceRow
                  key={branch}
                  reference={(
                    <label className="projects-overview__protect-row">
                      <input type="checkbox" checked={checked.has(branch)} disabled={!editable} onChange={() => toggle(branch)} />
                      <span className="projects-overview__branch-name">{branch}</span>
                    </label>
                  )}
                  detail={notInEffect(branch) ? (
                    <DetailPaneNotice
                      severity="warning"
                      density="compact"
                      placement="inline"
                      actions={(
                        <DetailPaneIconAction label={`Protect ${branch}`} tip="Protect branch" disabled={!editable} onClick={() => void save(savedNames)}>
                          <Icon name="identitySeal" />
                        </DetailPaneIconAction>
                      )}
                    >
                      Not in effect
                    </DetailPaneNotice>
                  ) : undefined}
                />
              ))}
            </div>
            <div className="projects-overview__protect-add">
              <input
                className="projects-overview__dialog-input"
                aria-label="Branch to protect"
                placeholder="Branch"
                list={listId}
                value={entry}
                disabled={!editable}
                onChange={(event) => setEntry(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter') return;
                  event.preventDefault();
                  add();
                }}
              />
              <datalist id={listId}>
                {suggestions.map((suggestion) => <option key={suggestion} value={suggestion} />)}
              </datalist>
              <DetailPaneIconAction label={`Protect ${name || 'branch'}`} tip="Add" disabled={!editable || !name} onClick={add}>
                <Icon name="add" />
              </DetailPaneIconAction>
            </div>
          </>
        ) : null}
        {error ? <DetailPaneNotice severity="error" density="compact" placement="inline">{error}</DetailPaneNotice> : null}
        <div className="projects-overview__dialog-actions">
          <button type="button" className="btn btn--xs btn--ghost" disabled={signing} onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn--xs" disabled={!editable || !changed} {...appTip('Asks for Touch ID')}>
            {signing ? 'Waiting for Touch ID' : 'Save'}
          </button>
        </div>
      </form>
    </DetailPaneModal>
  );
}
