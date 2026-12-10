'use strict';
/**
 * Unit test for the POP3 client using a tiny in-process fake server.
 * Uses only fictitious test data.
 */
const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const { Pop3Client } = require('../src/main/pop3');

const MSG = 'From: test@example.invalid\r\nSubject: Hello\r\n\r\n.leading dot\r\nBody\r\n';

function fakeServer() {
  return net.createServer((s) => {
    s.write('+OK ready\r\n');
    s.on('data', (d) => {
      for (const line of d.toString().split('\r\n').filter(Boolean)) {
        const [cmd] = line.split(' ');
        if (cmd === 'STLS') s.write('-ERR not supported\r\n');
        else if (cmd === 'USER' || cmd === 'PASS' || cmd === 'DELE') s.write('+OK\r\n');
        else if (cmd === 'UIDL') s.write('+OK\r\n1 abc\r\n2 def\r\n.\r\n');
        else if (cmd === 'RETR') s.write('+OK\r\n' + MSG.replace(/^\./m, '..') + '.\r\n');
        else if (cmd === 'QUIT') { s.write('+OK bye\r\n'); s.end(); }
        else s.write('-ERR unknown\r\n');
      }
    });
  });
}

test('POP3 login, UIDL and RETR with dot-unstuffing', async () => {
  const server = fakeServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const c = new Pop3Client({ host: '127.0.0.1', port: server.address().port, secure: false });
  await c.connect();
  await c.login('user', 'secret');
  assert.deepStrictEqual(await c.uidl(), [{ num: 1, uid: 'abc' }, { num: 2, uid: 'def' }]);
  assert.strictEqual((await c.retr(1)).toString(), MSG);
  await c.quit();
  server.close();
});
