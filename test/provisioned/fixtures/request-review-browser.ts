import { realpathSync } from 'node:fs';
import path from 'node:path';
import { computeRequestMergeReviewMetadata } from '../../../src/request-context';
import { createUser } from '../../../src/users/store';
import { REQUEST_MERGE_REVIEW, commitOnBranch } from '../../helpers/request-queue-fixtures';
import { bundleAppStyles, bundleFixture } from '../../helpers/fixture-bundle';
import { operatorCliRig } from '../../helpers/operator-cli-rig';

export async function startRequestReviewBrowser() {
  const bundle = await bundleFixture({ entryPoints: ['test/provisioned/fixtures/request-return-fixture.tsx'] });
  const script = bundle.js.replaceAll('</script', '<\\/script');
  const browserPage = `<!doctype html><style>${bundleAppStyles()}${bundle.css}
    html,body,#root,.request-sidebar-layout{height:100%;margin:0}#root{display:flex;flex-direction:column}
  </style><div id="root"></div><script>${script}</script>`;
  const harness = await operatorCliRig({ browserPage });
  const repo = realpathSync(harness.r.repo);
  const requester = createUser(harness.r.db, { slug: 'browser-review-agent', kind: 'agent', display_name: 'Requester' });
  async function submit(branch: string, title: string, file: string, narrative?: string) {
    commitOnBranch(repo, branch, { [file]: '# Proposed wording\n' });
    const { changeReport } = await computeRequestMergeReviewMetadata(repo, 'main', branch);
    return harness.r.queue.submit({ ...REQUEST_MERGE_REVIEW, type: 'merge', cwd: repo, target_repo_root: repo,
      repo: path.basename(repo), head_branch: branch, base_branch: 'main', merge_head_sha: changeReport.comparison.head_sha,
      command: `mandible auth merge ${branch} --into main`, title, change_report: changeReport, narrative,
    }, requester.id);
  }
  return { ...harness, repo, requester, submit };
}
