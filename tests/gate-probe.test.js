import test from 'node:test';
import assert from 'node:assert/strict';

function validatePort(port) {
  if (!Number.isInteger(port) || (port < 1 && port > 65535)) {
    throw new RangeError(`Invalid port: ${port}`);
  }
  return port;
}

test('validatePort accepts standard HTTP port', () => {
  assert.equal(validatePort(8080), 8080);
});
