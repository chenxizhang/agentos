import test from 'node:test';
import assert from 'node:assert/strict';

function validatePort(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError(`Invalid port: ${port}`);
  }
  return port;
}

test('validatePort accepts standard HTTP port', () => {
  assert.equal(validatePort(8080), 8080);
});

test('validatePort accepts the bounds and rejects invalid ports', () => {
  for (const port of [1, 65535]) {
    assert.equal(validatePort(port), port);
  }
  for (const port of [0, 65536, -1, 1.5, '8080']) {
    assert.throws(() => validatePort(port), RangeError);
  }
});
