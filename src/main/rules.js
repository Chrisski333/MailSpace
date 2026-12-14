'use strict';
/**
 * Rules (filters) for incoming mail and blocked senders.
 *
 * A rule has conditions on the message list summary (no download needed):
 *   field: 'from' | 'to' | 'subject' | 'any' (from, to and subject)
 *          | 'hasAttachments' (value 'yes'/'no') | 'priority' (value 'high'/'normal'/'low')
 *   op:    'contains' | 'notContains' | 'is' | 'startsWith' | 'endsWith'
 * and actions: move to a folder, mark as read, flag, delete (to the trash),
 * mark as junk. `match: 'any'` needs one condition, 'all' every condition.
 * With `stop` set, no further rule runs on a message the rule matched.
 *
 * Rules run on new messages of the inbox (mail.js calls applyRules() after
 * listing it). Every message is looked at only once: the keys of messages
 * already checked are remembered per account (store.getRuleSeen). The first
 * time an account is checked, the messages that are there already are only
 * remembered, not changed - "Apply now" in the rules dialog runs the rules
 * on them on request.
 *
 * Blocked senders (settings.blockedSenders: addresses or "@domain") are
 * checked before the rules; their messages go to the trash.
 *
 * This module only decides; the changes are carried out through the
 * functions passed in `ops` (mail.js), so it can be tested without servers.
 */

/** Lower-case, trimmed text. */
const norm = (v) => String(v ?? '').trim().toLowerCase();

/** "Name <address>" texts of a list of addresses. */
function addrText(list) {
  return [].concat(list || []).filter(Boolean).map((a) => `${a.name || ''} <${a.address || ''}>`);
}

/** The texts a condition looks at (each is tested on its own). */
function valuesOf(field, msg) {
  switch (field) {
    case 'from': return addrText(msg.from);
    case 'to': return addrText([].concat(msg.to || [], msg.cc || []));
    case 'subject': return [msg.subject || ''];
    case 'any': return [...addrText(msg.from), ...addrText([].concat(msg.to || [], msg.cc || [])), msg.subject || ''];
    default: return [];
  }
}

/** Does one text satisfy the operator? */
function test(op, text, value) {
  const t = norm(text);
  // "is" on an address field compares with the bare address as well.
  const bare = /<([^>]*)>$/.exec(t)?.[1] ?? t;
  switch (op) {
    case 'is': return t === value || bare === value;
    case 'startsWith': return t.startsWith(value) || bare.startsWith(value);
    case 'endsWith': return t.endsWith(value) || bare.endsWith(value) || t.replace(/>$/, '').endsWith(value);
    case 'contains':
    default: return t.includes(value);
  }
}

/** Does a message satisfy one condition? */
function conditionMatches(cond, msg) {
  const value = norm(cond.value);
  if (cond.field === 'hasAttachments') return !!msg.hasAttachments === (value !== 'no');
  if (cond.field === 'priority') return (msg.priority || 'normal') === (value || 'normal');
  const values = valuesOf(cond.field, msg);
  if (cond.op === 'notContains') return !values.some((v) => norm(v).includes(value));
  if (!value) return false; // an empty value would match everything
  return values.some((v) => test(cond.op, v, value));
}

/** Does a rule match a message (all or any of its conditions)? */
function ruleMatches(rule, msg) {
  const conds = rule.conditions || [];
  if (!conds.length) return false;
  return rule.match === 'any' ? conds.some((c) => conditionMatches(c, msg)) : conds.every((c) => conditionMatches(c, msg));
}

/** Is the sender of a message blocked? */
function isBlocked(blocked, msg) {
  const from = norm([].concat(msg.from || [])[0]?.address);
  if (!from || !blocked?.length) return false;
  const domain = from.slice(from.lastIndexOf('@'));
  return blocked.some((b) => b === from || (b.startsWith('@') && (domain === b || domain.endsWith('.' + b.slice(1)))));
}

/** Rules that apply to an account (its own and those for all accounts). */
function rulesFor(rules, accountId) {
  return (rules || []).filter((r) => r.enabled !== false && (!r.accountId || r.accountId === accountId));
}

/**
 * What should happen to a message: the list of actions in order, or [].
 * A blocked sender yields one 'delete' action. Actions that need a folder
 * of a specific account ("move") are dropped from rules for all accounts.
 */
function plan(msg, { rules, blocked }, accountId) {
  if (isBlocked(blocked, msg)) return [{ type: 'delete', blocked: true }];
  const actions = [];
  for (const rule of rulesFor(rules, accountId)) {
    if (!ruleMatches(rule, msg)) continue;
    for (const a of rule.actions || []) {
      if (a.type === 'move' && (!rule.accountId || !a.folder)) continue;
      actions.push(a);
    }
    if (rule.stop) break;
  }
  return actions;
}

/** Key under which a message is remembered as checked. */
const seenKey = (folder, msg) => (msg.messageId ? `m:${msg.messageId}` : `u:${folder}|${msg.uid}`);

/**
 * Apply rules and blocked senders to messages of one folder.
 * @param {string} accountId
 * @param {string} folder the folder the messages are in (the inbox)
 * @param {Array<object>} messages list summaries
 * @param {{rules:Array, blocked:string[], tags?:Array}} config
 * @param {{move:Function, flags:Function, trash:Function, junk:Function}} ops
 *        move(uid, target), flags(uid, {seen|flagged}), tag(uid, tag), trash(uid), junk(uid, msg)
 * @param {{seen?: Set<string>|null, all?: boolean}} [state] seen: keys checked
 *        before (null = first check: only remember); all: ignore `seen`
 * @returns {Promise<{removed: Set<string>, checked: string[], changed: number}>}
 *        removed: uids (as text) that left the folder; checked: new keys
 */
async function apply(accountId, folder, messages, config, ops, state = {}) {
  const removed = new Set();
  const checked = [];
  let changed = 0;
  const active = rulesFor(config.rules, accountId).length > 0 || (config.blocked || []).length > 0;
  for (const msg of messages) {
    const k = seenKey(folder, msg);
    if (!state.all && state.seen && state.seen.has(k)) continue;
    checked.push(k);
    if (!state.all && !state.seen) continue; // first check of the account
    if (!active) continue;
    const actions = plan(msg, config, accountId);
    if (!actions.length) continue;
    changed++;
    try {
      for (const a of actions) {
        if (a.type === 'read') await ops.flags(msg.uid, { seen: true });
        else if (a.type === 'flag') await ops.flags(msg.uid, { flagged: true });
        else if (a.type === 'tag') {
          // The tag as defined in the settings (it may have been deleted since).
          const tag = (config.tags || []).find((x) => x.id === a.tagId);
          if (tag && ops.tag) await ops.tag(msg.uid, tag);
        }
      }
      // Only one action can move the message away: the first one wins.
      const away = actions.find((a) => ['move', 'delete', 'junk'].includes(a.type));
      if (away?.type === 'move' && away.folder !== folder) await ops.move(msg.uid, away.folder);
      else if (away?.type === 'delete') await ops.trash(msg.uid);
      else if (away?.type === 'junk') await ops.junk(msg.uid, msg);
      if (away && !(away.type === 'move' && away.folder === folder)) removed.add(String(msg.uid));
    } catch {
      // A failing action (e.g. the target folder was deleted) must not stop
      // the other messages; the message stays where it is.
    }
  }
  return { removed, checked, changed };
}

module.exports = { apply, plan, ruleMatches, conditionMatches, isBlocked, rulesFor, seenKey };
