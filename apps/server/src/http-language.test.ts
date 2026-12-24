import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { responses } from './http';
import { notFound } from './errors';
import { projectArchive } from './project-archive';

test('shared API descriptions and errors use English without changing identifiers', () => {
  const descriptions = responses(z.string());
  assert.equal(descriptions[200].description, 'Success');
  assert.equal(descriptions[404].description, 'Not found or inaccessible');
  assert.deepEqual({ code: notFound().code, status: notFound().status, message: notFound().message },
    { code: 'not_found', status: 404, message: 'Resource not found or inaccessible' });
});

test('project archive errors explain limits and retain stable codes', () => {
  assert.throws(() => projectArchive({ name: 'example', files: [] }, value => value),
    { code: 'invalid_project', message: 'Provide 2–64 UTF-8 project files with safe, non-conflicting paths and a total size of at most 512 KiB' });
  assert.throws(() => projectArchive({ name: 'example', files: [{ path: 'a', content: 'secret' }, { path: 'b', content: 'ok' }] }, value => value.replace('secret', 'hidden')),
    { code: 'artifact_contains_secret', message: 'Project contains known credentials from the current run and was not saved' });
});
