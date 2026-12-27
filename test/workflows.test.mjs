// The scripts inside the workflows, run as GitHub runs them (bash -eo pipefail),
// with stand-ins for GitHub, R2 and linuxlive itself.
//   node --test test/*.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { posix, repoText, sandbox } from './helpers/shell.mjs';

const python = execFileSync(posix ? 'python3' : 'python', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim().replace(/\\/g, '/');
const sha = 'a'.repeat(64);

/** Runs a step, found by its name (or id), with GitHub's files for outputs and the summary. */
function step(box, workflow, name, { env = {}, cwd } = {}) {
  const file = `.github/workflows/${workflow}.yml`;
  const lines = repoText(file).split('\n');
  const at = lines.findIndex((l) => l.trim().replace(/^- /, '') === `name: ${name}`);
  assert.ok(at >= 0, `no step called ${name}`);
  const run = lines.findIndex((l, n) => n >= at && /^\s*run: /.test(l));
  let text = lines[run].replace(/^\s*run: /, ''), before = run;
  if (text === '|') {
    const indent = lines[run + 1].search(/\S/);
    let end = run + 1;
    while (end < lines.length && (!lines[end].trim() || lines[end].search(/\S/) >= indent)) end++;
    text = lines.slice(run + 1, end).map((l) => l.slice(indent)).join('\n');
    before = run + 1;
  }
  for (const name of ['output', 'summary']) if (!box.has(`/${name}`)) box.write(`/${name}`);
  for (const name of ['python', 'python3']) box.stub(name, `exec "${python}" "$@"`);
  return box.run(file, [], { text, before, cwd, options: ['--noprofile', '--norc', '-eo', 'pipefail'], env: {
    GITHUB_OUTPUT: box.at('/output'), GITHUB_STEP_SUMMARY: box.at('/summary'), GITHUB_REPOSITORY: 'Someone/builds', GITHUB_RUN_ID: '77',
    GITHUB_SERVER_URL: 'https://github.com', BUCKET: 'bucket', R2_ENDPOINT: 'https://r2.test', ...env } });
}

// ---- build.yml: what is let in

test('a build is named by its branch, and only by a proper name', (t) => {
  const box = sandbox(t);
  const guard = (REF) => step(box, 'build', "The build's name, from its branch", { env: { REF } }).code;
  assert.equal(guard('build/moon-unit-a1b2c3'), 0);
  assert.equal(box.read('/output'), 'id=moon-unit-a1b2c3\n');
  for (const ref of ['main', 'builds/x-a1b2c3', 'build/', 'build/x', 'build/Moon-a1b2c3', 'build/../../x-a1b2c3', 'build/x;id-a1b2c3', `build/${'x'.repeat(40)}-a1b2c3`]) {
    assert.equal(guard(ref), 1, ref);
  }
  assert.equal(box.read('/output'), 'id=moon-unit-a1b2c3\n', 'a refused name goes no further');
});

test("a branch may change only the kit's files", (t) => {
  const box = sandbox(t);
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.org', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], { cwd: box.at('/distro'), stdio: 'pipe' });
  const kit = ['linuxlive.yaml', 'assets/wallpaper.png', 'assets/wallpaper.jpg', 'assets/logo.png', 'assets/splash/splash.script', 'assets/splash/bar-1.png', 'files/motd'];
  box.write('/distro/README.md', 'x');
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-qm', 'main');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const changed = (...files) => {
    git('checkout', '-q', '-B', 'build', 'main');
    for (const f of files) box.write(`/distro/${f}`, 'new');
    git('add', '.');
    git('commit', '-qm', 'kit');
    return step(box, 'build', "Only the kit's files changed", { cwd: box.at('/distro') });
  };
  const good = changed(...kit);
  assert.equal(good.code, 0, good.err);
  assert.equal(good.out.trim().split('\n').length, kit.length);
  for (const bad of ['scripts/build.sh', '.github/workflows/build.yml', 'README.md', 'files/a/b', 'files/.hidden', 'assets/splash/x.sh', 'linuxlive.yaml.sh', 'assets/other.png']) {
    const { code, err } = changed('linuxlive.yaml', bad);
    assert.equal(code, 1, bad);
    assert.ok(err.includes(`more than a distro kit: ${bad}`), err);
  }
});

test('a spec with code of its own is refused, and ARM64 is passed on', (t) => {
  const box = sandbox(t);
  box.write('/linuxlive/linuxlive/__init__.py');
  box.write('/linuxlive/linuxlive/__main__.py', 'import os, sys\nassert sys.argv[1:] == ["validate", "distro/linuxlive.yaml"]\nsys.exit(int(os.environ.get("INVALID", 0)))\n');
  box.write('/linuxlive/linuxlive/spec.py', `import os
class load_spec:
    def __init__(self, path):
        self.name, self.version = "Moon", "0.1"
        self.runs_own_code = "CODE" in os.environ
        self.arches = os.environ["ARCHES"].split()
`);
  const code = (env) => { box.write('/output'); return step(box, 'build', 'No code of its own', { env: { PYTHONPATH: box.at('/linuxlive'), ARCHES: 'amd64', ...env } }); };
  assert.equal(code().code, 0);
  assert.equal(box.read('/output'), 'arm64=false\n');
  assert.equal(code({ ARCHES: 'amd64 arm64' }).code, 0);
  assert.equal(box.read('/output'), 'arm64=true\n');
  const own = code({ CODE: '1' });
  assert.equal(own.code, 1);
  assert.match(own.err, /only distros without code of their own/);
  assert.equal(code({ INVALID: '3' }).code, 3);
  assert.equal(box.read('/output'), '');
});

// ---- build.yml: what goes out

function built(t, arm = false) {
  const box = sandbox(t);
  for (const name of ['moon-a1b2c3', ...(arm ? ['moon-a1b2c3-arm64'] : [])]) {
    box.write(`/iso/${name}.iso`, name);
    box.write(`/iso/${name}.iso.sha256`, `${sha}  ${name}.iso\n`);
    box.write(`/iso/${name}.iso.packages`, 'vim 1\n');
  }
  box.write('/results/meta.json', JSON.stringify({ base: 'ubuntu', linuxlive: { ref: 'v9' } }));
  box.write('/results/modes/uefi-usb/result.json', JSON.stringify({ outcome: 'session', facts: { os_pretty_name: ['Moon 0.1'], installer_icon: ['desktop'] } }));
  box.write('/results/modes/uefi-usb/screenshot-1.png');
  box.write('/results/modes/bios-cd/result.json', JSON.stringify({ outcome: 'booted' }));
  return box;
}
const ID = { ID: 'moon-a1b2c3' };

test('every ISO has to match its SHA-256 and have a package list', (t) => {
  const check = (box) => step(box, 'build', 'Check the ISO against its SHA-256', { cwd: box.at('/iso') }).code;
  const box = built(t, true);
  const sums = () => { for (const n of ['moon-a1b2c3', 'moon-a1b2c3-arm64']) box.write(`/iso/${n}.iso.sha256`, execFileSync('sha256sum', [`${n}.iso`], { cwd: box.at('/iso'), encoding: 'utf8' })); };
  sums();
  assert.equal(check(box), 0);
  box.write('/iso/moon-a1b2c3.iso.packages', '');
  assert.equal(check(box), 1);
  box.write('/iso/moon-a1b2c3.iso.packages', 'vim 1\n');
  box.write('/iso/moon-a1b2c3.iso', 'changed');
  assert.equal(check(box), 1, 'the first of two is wrong');
});

test('build.json says what was built', (t) => {
  const base = 'https://downloads.linuxlive.com/builds/moon-a1b2c3';
  const describe = (box) => { const r = step(box, 'build', 'Describe the build', { env: ID }); assert.equal(r.code, 0, r.err); return JSON.parse(box.read('/build.json')); };
  assert.deepEqual(describe(built(t)), {
    id: 'moon-a1b2c3', run: { id: '77', url: 'https://github.com/Someone/builds/actions/runs/77' }, base: 'ubuntu', linuxlive: 'v9',
    iso: { url: `${base}/moon-a1b2c3.iso`, bytes: 11, sha256: sha }, packages: `${base}/moon-a1b2c3.iso.packages`, screen: `${base}/screen.png`,
    osPrettyName: 'Moon 0.1', installable: true, boots: { 'bios-cd': 'booted', 'uefi-usb': 'session' },
  });
  assert.deepEqual(describe(built(t, true)).arm64, { iso: { url: `${base}/moon-a1b2c3-arm64.iso`, bytes: 17, sha256: sha }, packages: `${base}/moon-a1b2c3-arm64.iso.packages` });
});

test('the upload ends with build.json, and stops at the first failure', (t) => {
  const box = built(t, true);
  box.stub('aws', 'case "$*" in *"${FAIL:-nothing}"*) exit 1 ;; esac');
  assert.equal(step(box, 'build', 'Upload to R2', { env: ID }).code, 0);
  const keys = box.calls('aws').map((c) => /s3:\/\/bucket\/builds\/moon-a1b2c3\/(\S+) --endpoint-url https:\/\/r2\.test /.exec(c)[1]);
  assert.deepEqual([...keys].sort(), ['build.json', 'moon-a1b2c3-arm64.iso', 'moon-a1b2c3-arm64.iso.packages', 'moon-a1b2c3-arm64.iso.sha256',
    'moon-a1b2c3.iso', 'moon-a1b2c3.iso.packages', 'moon-a1b2c3.iso.sha256', 'screen.png']);
  assert.equal(keys.at(-1), 'build.json');
  assert.equal(box.read('/summary'), 'https://downloads.linuxlive.com/builds/moon-a1b2c3/moon-a1b2c3.iso\n');
  assert.equal(step(box, 'build', 'Upload to R2', { env: { ...ID, FAIL: 'screen.png' } }).code, 1);
  assert.equal(box.calls('aws').filter((c) => c.includes('/build.json')).length, 1, 'no build.json for a half upload');
});

// ---- cleanup.yml

const day = (n) => new Date(Date.now() - n * 86400000).toISOString().replace(/\.\d+/, '');
const refs = { 'old-a1b2c3': day(31), 'new-a1b2c3': day(29), 'Odd name': day(99) };

function cleanup(t, env = {}) {
  const box = sandbox(t);
  box.stub('aws', '[ -z "${R2_DOWN:-}" ]');
  box.stub('jq', `[ "$*" = "-sRr @uri" ] && exec "${python}" -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.stdin.read(), safe=""))'`);
  box.stub('gh', `case "$*" in
  *matching-refs/heads/build/*) printf '%s\\n' ${Object.keys(refs).map((r, i) => `"refs/heads/build/${r.replace(' ', '_')} sha${i}"`).join(' ')} ;;
${Object.values(refs).map((made, i) => `  *git/commits/sha${i}\\ *) echo ${made} ;;`).join('\n')}
  *packages/container*) [ -n "\${IMAGES:-}" ] ;;
esac`);
  const result = step(box, 'cleanup', 'Delete old builds', { env: { DAYS: '30', DRY_RUN: 'false', ...env } });
  return { box, ...result, deleted: box.calls('gh').filter((c) => c.includes('-X DELETE')).map((c) => c.split(' ').pop()) };
}

test('a build older than 30 days goes: its files, its images and its branch', (t) => {
  const { box, code, out, err, deleted } = cleanup(t, { IMAGES: '1' });
  assert.equal(code, 0, err);
  assert.deepEqual(box.calls('aws'), ['aws s3 rm s3://bucket/builds/old-a1b2c3/ --recursive --endpoint-url https://r2.test']);
  assert.deepEqual(deleted, ['users/Someone/packages/container/builds%2Fold-a1b2c3', 'users/Someone/packages/container/builds%2Fold-a1b2c3-arm64', 'repos/Someone/builds/git/refs/heads/build/old-a1b2c3']);
  assert.match(out, /^keep new-a1b2c3 /m);
  assert.match(out, /^skipping refs\/heads\/build\/Odd_name$/m);
  assert.match(box.read('/summary'), /^- deleted old-a1b2c3, built \S+\n$/);
});

test('a build without an image is still deleted', (t) => {
  const { code, out, deleted } = cleanup(t);
  assert.equal(code, 0);
  assert.equal(out.match(/no image to delete/g).length, 2);
  assert.equal(deleted.at(-1), 'repos/Someone/builds/git/refs/heads/build/old-a1b2c3');
});

test('a dry run only lists', (t) => {
  const { box, code, out, deleted } = cleanup(t, { DRY_RUN: 'true' });
  assert.equal(code, 0);
  assert.match(out, /^delete old-a1b2c3 /m);
  assert.deepEqual([deleted, box.calls('aws')], [[], []]);
});

test('when R2 cannot delete, the branch stays for the next day', (t) => {
  const { code, deleted } = cleanup(t, { R2_DOWN: '1' });
  assert.equal(code, 1);
  assert.deepEqual(deleted, []);
});

test('the schedule is kept on', (t) => {
  const box = sandbox(t);
  box.stub('gh');
  assert.equal(step(box, 'cleanup', 'Keep this schedule on').code, 0);
  assert.deepEqual(box.calls('gh'), ['gh api -X PUT repos/Someone/builds/actions/workflows/cleanup.yml/enable']);
});
