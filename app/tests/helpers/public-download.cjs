const assert = require('node:assert/strict');
const dns = require('node:dns/promises');
const https = require('node:https');
const http = require('node:http');

// Model a public HTTPS endpoint using a local fixture, without weakening production policy.
// Exercise the pinned lookup callback before routing the test transport to the fixture.
module.exports = function publicDownload(t, resolve = () => [{ address: '93.184.216.34', family: 4 }]) {
  const requests = [];
  const lookups = [];
  t.mock.method(dns, 'lookup', async (hostname, options) => {
    assert.deepEqual(options, { all: true });
    lookups.push(hostname);
    return resolve(hostname);
  });
  t.mock.method(https, 'request', (url, options, callback) => {
    assert.equal(url.protocol, 'https:');
    assert.equal(options.agent, false);
    assert.equal(options.rejectUnauthorized, undefined);
    let pinned;
    options.lookup(url.hostname, { all: true }, (err, addresses) => {
      assert.ifError(err);
      pinned = addresses[0];
    });
    options.lookup(url.hostname, {}, (err, address, family) => {
      assert.ifError(err);
      assert.deepEqual({ address, family }, pinned);
    });
    requests.push({ url: url.href, pinned });
    return http.request({
      hostname: '127.0.0.1', port: url.port, path: url.pathname + url.search,
      method: options.method, headers: { ...options.headers, Host: url.host },
      signal: options.signal, agent: false,
    }, callback);
  });
  return { requests, lookups };
};
