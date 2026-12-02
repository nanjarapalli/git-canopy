// Keeps the top bar on one row: when it doesn't fit, it gives up space step
// by step (CSS classes f1…f11, see style.css) and moves buttons into the ⋯ menu.
import { $, menuBelow } from './util.js';

const LEVELS = 11;
// level → buttons that move into the ⋯ menu from that level on
// (level 8 hides the repository name, 10 the tab names)
const MOVE = { 4: 'help-btn', 5: 'theme-btn', 6: 'stash-btn', 7: 'cleanup-btn', 9: 'refresh-btn' };

/** "Refresh (F5)" → label "Refresh", hint "F5". */
function describe(b) {
  const text = b.querySelector('span[data-t]')?.textContent.trim();
  const title = b.title || '';
  const m = title.match(/^(.*?)\s*\(([^()]*)\)$/);
  const key = m && !/\s/.test(m[2]) ? m[2] : '';
  return { label: text || (m ? m[1] : title), hint: key };
}

export function fitTopbar() {
  const bar = $('#topbar');
  const more = $('#more-btn');
  let moved = [];
  const apply = (level) => {
    for (let i = 1; i <= LEVELS; i++) bar.classList.toggle('f' + i, i <= level);
    moved = Object.entries(MOVE).filter(([l]) => Number(l) <= level).map(([, id]) => id);
    for (const id of Object.values(MOVE)) $('#' + id).classList.toggle('in-more', moved.includes(id));
    more.hidden = !moved.length;
  };
  const fit = () => {
    let level = 0;
    apply(0);
    while (level < LEVELS && bar.scrollWidth > bar.clientWidth + 1) apply(++level);
    watch.takeRecords(); // our own changes
  };
  let queued = false;
  const later = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; fit(); });
  };
  // the content changes too: branch name, counts, the update button
  const watch = new MutationObserver(later);
  watch.observe(bar, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['hidden'] });
  addEventListener('resize', later);
  document.fonts?.ready.then(later);
  more.onclick = () => menuBelow(more, moved.map((id) => {
    const b = $('#' + id);
    return { ...describe(b), action: () => b.click() };
  }));
  fit();
}
