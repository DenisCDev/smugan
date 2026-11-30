// @ts-check
// A browser-side check for a project's UI smoke test: controls that a click at
// their center would not reach, because another element covers them.
//
//   import { unclickableControls } from 'smugan/src/ui-hit-test.mjs';
//   expect(await page.evaluate(unclickableControls)).toEqual([]);
//
// page.evaluate sends the function's source to the page, so it must not use
// anything outside its own body.

/**
 * @typedef {{ control: string, x: number, y: number, hit: string | null }} HitFailure
 * `control` and `hit` describe the element (tag, id, classes, text); `hit` is
 * what `elementFromPoint` found at the control's center, null for nothing.
 */

/**
 * Every visible, enabled control whose center, inside the viewport, lands on
 * something other than the control, a descendant of it or one of its labels.
 * Controls outside the viewport are not tested: scroll before calling.
 * @param {Document | ShadowRoot} [root]
 * @returns {HitFailure[]}
 */
export function unclickableControls(root = document) {
  const CONTROLS = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, '
    + '[role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="menuitem"], [role="option"], '
    + '[tabindex]:not([tabindex="-1"]), [contenteditable=""], [contenteditable="true"]';
  /** @param {Element | null} el */
  const describe = (el) => {
    if (!el) return null;
    const id = el.id ? `#${el.id}` : '';
    const classes = typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/).join('.') : '';
    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
    return `${el.tagName.toLowerCase()}${id}${classes}${text ? ` "${text}"` : ''}`;
  };
  const view = (root.ownerDocument ?? /** @type {Document} */ (root)).defaultView;
  /** @type {HitFailure[]} */
  const failures = [];
  for (const el of root.querySelectorAll(CONTROLS)) {
    if (el.matches(':disabled, [aria-disabled="true"]')) continue;
    const visible = typeof el.checkVisibility === 'function'
      ? el.checkVisibility({ visibilityProperty: true })
      : view?.getComputedStyle(el).visibility !== 'hidden';
    if (!visible) continue;
    // The first box, not the bounding one: a link that wraps to a second line
    // has its bounding center over the text between the two.
    const box = [...el.getClientRects()].find((r) => r.width > 0 && r.height > 0);
    if (!box) continue;
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    if (!view || x < 0 || y < 0 || x >= view.innerWidth || y >= view.innerHeight) continue;
    const hit = root.elementFromPoint(x, y);
    const labels = 'labels' in el && el.labels ? [.../** @type {NodeListOf<HTMLLabelElement>} */ (el.labels)] : [];
    if (hit && (el.contains(hit) || labels.some((label) => label.contains(hit)))) continue;
    failures.push({ control: /** @type {string} */ (describe(el)), x: Math.round(x), y: Math.round(y), hit: describe(hit) });
  }
  return failures;
}
