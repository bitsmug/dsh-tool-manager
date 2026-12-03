import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';

const workflow = parse(await readFile(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'));

test('release workflow rebuilds an exact tag from push or manual dispatch', () => {
  assert.deepEqual(workflow.on.push.tags, ['v*']);
  assert.equal(workflow.on.workflow_dispatch.inputs.tag.required, true);
  assert.match(workflow.env.RELEASE_TAG, /github\.event_name == 'workflow_dispatch'/);
  for (const job of ['verify', 'release', 'publish-npm']) {
    const checkout = workflow.jobs[job].steps.find(step => step.uses === 'actions/checkout@v4');
    assert.equal(checkout.with.ref, 'refs/tags/${{ env.RELEASE_TAG }}', `${job} must check out the tag, not the selected branch`);
  }
  const version = workflow.jobs.verify.steps.find(step => step.name === 'Tag must match package.json version');
  assert.match(version.run, /"v\$pkg" != "\$RELEASE_TAG"/);
  const notes = workflow.jobs.release.steps.find(step => step.name === 'Extract release notes from CHANGELOG.md');
  assert.equal(notes.with.version, '${{ env.RELEASE_TAG }}');
  const release = workflow.jobs.release.steps.find(step => step.name === 'Create GitHub Release');
  assert.equal(release.with.tag_name, '${{ env.RELEASE_TAG }}');
  assert.equal(release.with.files, '${{ runner.temp }}/release-bundle/dsh-tool-manager.tgz');
});

test('forks cannot publish upstream npm package without explicit opt-in', () => {
  const npm = workflow.jobs['publish-npm'];
  assert.equal(npm.needs, 'release');
  assert.equal(npm.if, "${{ github.repository == 'pan17/dsh-tool-manager' || vars.ENABLE_NPM_PUBLISH == 'true' }}");
  assert.ok(npm.steps.some(step => step.run === 'npm publish'));
});
