import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseGitPath, splitCgiHeaders } from '../src/git-http.js';

test('parseGitPath allows only the smart HTTP fetch protocol', () => {
  assert.equal(parseGitPath('/api/sessions', 'GET', ''), null);
  assert.deepEqual(parseGitPath('/git/s1/repo/info/refs', 'GET', 'service=git-upload-pack'), { session: 's1', folder: 'repo', rest: 'info/refs' });
  assert.deepEqual(parseGitPath('/git/s1/repo.git/git-upload-pack', 'POST', ''), { session: 's1', folder: 'repo', rest: 'git-upload-pack' });
  assert.equal(parseGitPath('/git/s1/repo/info/refs', 'GET', 'service=git-receive-pack').status, 403);
  assert.equal(parseGitPath('/git/s1/repo/git-receive-pack', 'POST', '').status, 403);
  assert.equal(parseGitPath('/git/s1/repo/info/refs', 'GET', '').status, 404);          // dumb protocol
  assert.equal(parseGitPath('/git/s1/repo/HEAD', 'GET', '').status, 404);
  assert.equal(parseGitPath('/git/s1/repo/git-upload-pack', 'GET', '').status, 404);
  assert.equal(parseGitPath('/git/s1/../info/refs', 'GET', 'service=git-upload-pack').status, 404);
  assert.equal(parseGitPath('/git/s1/a/b/info/refs', 'GET', 'service=git-upload-pack').status, 404); // nested folder: rest is not served
  assert.equal(parseGitPath('/git/S1/repo/info/refs', 'GET', 'service=git-upload-pack').status, 404);
});

test('splitCgiHeaders parses status and headers', () => {
  assert.equal(splitCgiHeaders(Buffer.from('Content-Type: x\r\n')), null);
  const h = splitCgiHeaders(Buffer.from('Status: 403 Forbidden\r\nContent-Type: text/plain\r\n\r\nno'));
  assert.equal(h.status, 403);
  assert.deepEqual(h.headers, { 'Content-Type': 'text/plain' });
  assert.equal(h.body.toString(), 'no');
  assert.equal(splitCgiHeaders(Buffer.from('Expires: 0\n\nbody')).status, 200);
});
