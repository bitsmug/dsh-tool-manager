import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// release-flow/keep-a-changelog-action@v3 constructs a Date for each release;
// a missing date becomes Invalid Date and crashes when it formats release notes.
function validateChangelog(changelog, packageVersion) {
  const headings = [...changelog.matchAll(/^##\s+\[([^\]]+)\](.*)$/gm)]
    .filter(([, version]) => version.toLowerCase() !== 'unreleased');
  assert.ok(headings.length > 0, 'CHANGELOG must contain release headings');
  assert.equal(headings.filter(([, version]) => version === packageVersion).length, 1,
    `CHANGELOG must contain exactly one section for package version ${packageVersion}`);
  for (const [, version, suffix] of headings) {
    const date = suffix.match(/^\s+-\s+(\d{4}-\d{2}-\d{2})(?:\s|$)/)?.[1];
    assert.ok(date, `CHANGELOG release ${version} must have a YYYY-MM-DD date`);
    const parsed = new Date(`${date}T00:00:00Z`);
    assert.ok(Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date,
      `CHANGELOG release ${version} has an invalid date ${date}`);
  }
}

test('every release heading has a valid date and the package version is documented', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const changelog = await readFile(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  validateChangelog(changelog, pkg.version);
});

test('rejects the missing release date that broke GitHub Actions', () => {
  assert.throws(() => validateChangelog('## [Unreleased]\n\n## [1.7.0]\n', '1.7.0'), /1\.7\.0 must have a YYYY-MM-DD date/);
  assert.throws(() => validateChangelog('## [1.7.0] - 2026-02-30\n', '1.7.0'), /invalid date/);
  assert.throws(() => validateChangelog('## [1.6.0] - 2026-11-26\n', '1.7.0'), /exactly one section/);
  assert.doesNotThrow(() => validateChangelog('## [Unreleased]\n\n## [1.7.0] - 2026-12-03\n', '1.7.0'));
});
