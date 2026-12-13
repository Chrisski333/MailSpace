'use strict';
/**
 * Page sizes of message lists. Every account chooses how many messages a
 * list loads at a time (account dialog: 25, 50, 100, 200 or all); mail.js
 * passes the choice to the backends as { pageSize }.
 */

/** Page size when an account has none (and the size before 2.2.0). */
const DEFAULT_PAGE_SIZE = 50;
/** The choices offered in the account dialog ('all' loads everything). */
const PAGE_SIZES = [25, 50, 100, 200, 'all'];

/** Number of messages per page: a positive integer, or Infinity for "all". */
function pageSize(opts) {
  const v = opts?.pageSize;
  if (v === 'all') return Infinity;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_PAGE_SIZE;
}

/**
 * Index range [start, end) of a page. With "all" there is only page 0
 * (0 * Infinity would be NaN).
 */
function pageRange(page, size) {
  if (size === Infinity) return page > 0 ? [0, 0] : [0, Infinity];
  return [page * size, (page + 1) * size];
}

module.exports = { DEFAULT_PAGE_SIZE, PAGE_SIZES, pageSize, pageRange };
