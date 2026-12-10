'use strict';
/** mailto: parsing and the conversation view's grouping. */
const test = require('node:test');
const assert = require('node:assert');
const { parseMailto, fromArgv } = require('../src/main/mailto');
const { groupThreads, normSubject } = require('../src/shared/threads');

test('mailto: links are parsed (RFC 6068)', () => {
  const m = parseMailto('mailto:a@example.invalid,b@example.invalid?cc=c@example.invalid&subject=Hello%20there&body=Line%201%0D%0ALine%202&bcc=d@example.invalid');
  assert.deepStrictEqual(m, {
    to: 'a@example.invalid,b@example.invalid', cc: 'c@example.invalid', bcc: 'd@example.invalid',
    subject: 'Hello there', body: 'Line 1\nLine 2'
  });
  assert.strictEqual(parseMailto('MAILTO:x+tag@example.invalid').to, 'x+tag@example.invalid');
  assert.strictEqual(parseMailto('https://example.invalid'), null);
  assert.strictEqual(fromArgv(['/usr/bin/mailspace', '--flag', 'mailto:z@example.invalid']), 'mailto:z@example.invalid');
});

test('subjects are normalised for threading', () => {
  assert.strictEqual(normSubject('Re: AW: [list] Fwd:  Meeting   plan'), 'meeting plan');
  assert.strictEqual(normSubject('SV: Möte'), 'möte');
});

test('messages are grouped into conversations', () => {
  const msgs = [
    { uid: 1, subject: 'Plan', date: '2025-01-01T10:00:00Z', messageId: '<a@x>', seen: true },
    { uid: 2, subject: 'Re: Plan', date: '2025-01-02T10:00:00Z', messageId: '<b@x>', inReplyTo: '<a@x>', seen: false },
    { uid: 3, subject: 'AW: Plan', date: '2025-01-03T10:00:00Z', messageId: '<c@x>', seen: true },
    { uid: 4, subject: 'Hello', date: '2025-01-04T10:00:00Z', messageId: '<d@x>', seen: true },
    { uid: 5, subject: 'Hello', date: '2025-01-05T10:00:00Z', messageId: '<e@x>', seen: true }, // unrelated, same subject
    { uid: 6, subject: 'Other', date: '2025-01-06T10:00:00Z', threadId: 'T1', seen: true },
    { uid: 7, subject: 'Different subject', date: '2025-01-07T10:00:00Z', threadId: 'T1', seen: true }
  ];
  const threads = groupThreads(msgs, (m) => String(m.uid));
  const sizes = threads.map((t) => t.messages.map((m) => m.uid));
  assert.deepStrictEqual(sizes, [[7, 6], [5], [4], [3, 2, 1]]);
  assert.strictEqual(threads[3].unread, 1);
  assert.strictEqual(threads[3].key, 't:1');
});
