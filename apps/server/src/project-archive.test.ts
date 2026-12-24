import { chineseSamples } from './locales/zh-CN.samples';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { unzipSync } from 'fflate';
import { projectArchive } from './project-archive';

const make = (paths: string[], content = chineseSamples.archiveContent) =>
  projectArchive({ name: 'todo', files: paths.map(path => ({ path, content })) }, text => text.replace('private-value', 'hidden'));

test('project export preserves UTF-8 source in one directory and checks secrets before compression', () => {
  const output = make(['README.md', `src/${chineseSamples.archivePath}`]);
  assert.equal(output.mediaType, 'application/zip');
  assert.equal(output.name, 'todo.zip');
  const files = unzipSync(Buffer.from(output.contentBase64, 'base64'));
  assert.deepEqual(Object.keys(files), ['todo/README.md', `todo/src/${chineseSamples.archivePath}`]);
  assert.equal(Buffer.from(files[`todo/src/${chineseSamples.archivePath}`]!).toString(), chineseSamples.archiveContent);
  assert.throws(() => make(['index.html', 'main.js'], 'private-value'), { code: 'artifact_contains_secret' });
  assert.throws(() => make(['index.html', 'private-value.js']), { code: 'artifact_contains_secret' });
});

test('invalid project paths, collisions and limits reject the entire export', () => {
  for (const path of ['../x', '/x', 'C:/file', 'src/../file', 'a\\b', 'a//b', '.git/config', 'con.txt', 'file.', 'x\0', 'x/COM1.ts', 'x/./app.js']) {
    assert.throws(() => make(['index.html', path]), { code: 'invalid_project' });
  }
  for (const paths of [['one'], ['app.js', 'APP.js'], ['src/app', 'src'], ['src', 'SRC/file'], Array.from({length:65}, (_,i)=>'f'+i)])
    assert.throws(() => make(paths), { code: 'invalid_project' });
  assert.throws(() => make(['index.html', 'main.js'], chineseSamples.archiveCharacter.repeat(100000)), { code: 'invalid_project' });
  assert.throws(() => make(['index.html', 'main.js'], '\ud800'), { code: 'invalid_project' });
});
