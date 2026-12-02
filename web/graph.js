// Lane layout for the commit graph, built incrementally as pages of commits
// arrive (newest first). Each commit keeps the lane it was first expected in,
// so lines stay straight; freed lanes are reused.

export const LANE_W = 14;
export const ROW_H = 24;

const PALETTE_LIGHT = ['#2f9e5b', '#2b6cb0', '#d53f8c', '#dd6b20', '#805ad5', '#319795', '#b7791f', '#e53e3e'];
const PALETTE_DARK = ['#48bb78', '#63b3ed', '#f687b3', '#f6ad55', '#b794f4', '#4fd1c5', '#ecc94b', '#fc8181'];
const systemDark = matchMedia('(prefers-color-scheme: dark)');
const isDark = () => {
  const t = document.documentElement.dataset.theme;
  return t ? t === 'dark' : systemDark.matches;
};
export const laneColor = (i) => (isDark() ? PALETTE_DARK : PALETTE_LIGHT)[i % 8];

export class GraphLayout {
  constructor() {
    this.lanes = [];   // hash expected next in each lane, or null
    this.colors = [];  // color index per lane
    this.next = 0;
    this.rows = [];
  }

  free() {
    const i = this.lanes.indexOf(null);
    return i === -1 ? this.lanes.length : i;
  }

  open(hash) {
    const i = this.free();
    this.lanes[i] = hash;
    this.colors[i] = this.next++;
    return i;
  }

  add(commit) {
    const lanes = this.lanes;
    const before = lanes.slice();
    const beforeColors = this.colors.slice();
    let col = lanes.indexOf(commit.h);
    if (col === -1) col = this.open(commit.h);
    const color = this.colors[col];
    for (let i = 0; i < lanes.length; i++) if (i !== col && lanes[i] === commit.h) lanes[i] = null;

    const parentCols = [];
    const [first, ...rest] = commit.p;
    if (first === undefined) {
      lanes[col] = null;
    } else {
      const existing = lanes.indexOf(first);
      if (existing !== -1 && existing !== col) {
        lanes[col] = null; // first parent already has a lane: join it
        parentCols.push(existing);
      } else {
        lanes[col] = first;
        parentCols.push(col);
      }
    }
    for (const p of rest) {
      let j = lanes.indexOf(p);
      if (j === -1) j = this.open(p);
      parentCols.push(j);
    }
    while (lanes.length && lanes[lanes.length - 1] === null) { lanes.pop(); this.colors.pop(); }

    const row = { col, color, before, beforeColors, after: lanes.slice(), afterColors: this.colors.slice(), parentCols };
    row.width = Math.max(before.length, row.after.length, col + 1);
    this.rows.push(row);
    return row;
  }
}

const x = (i) => LANE_W / 2 + i * LANE_W + 4;

function curve(x1, y1, x2, y2) {
  if (x1 === x2) return `M${x1} ${y1}L${x2} ${y2}`;
  const my = (y1 + y2) / 2;
  return `M${x1} ${y1}C${x1} ${my} ${x2} ${my} ${x2} ${y2}`;
}

/** SVG markup for one row of the graph. */
export function rowSVG(row, commit, { isHead, pseudo, lanes }) {
  const w = Math.max(lanes || 0, row.width) * LANE_W + 8;
  const mid = ROW_H / 2;
  const parts = [];
  row.before.forEach((h, i) => {
    if (h === null) return;
    const c = laneColor(row.beforeColors[i]);
    if (h === commit.h) parts.push(`<path d="${curve(x(i), 0, x(row.col), mid)}" stroke="${c}"/>`);
    else parts.push(`<path d="M${x(i)} 0L${x(i)} ${ROW_H}" stroke="${c}"/>`);
  });
  row.parentCols.forEach((j, k) => {
    const c = laneColor(k === 0 && j === row.col ? row.color : row.afterColors[j]);
    parts.push(`<path d="${curve(x(row.col), mid, x(j), ROW_H)}" stroke="${c}"/>`);
  });
  const c = laneColor(row.color);
  const cx = x(row.col);
  if (pseudo) {
    parts.push(`<circle cx="${cx}" cy="${mid}" r="4.5" fill="var(--bg)" stroke="${c}" stroke-dasharray="2 2"/>`);
  } else if (isHead) {
    parts.push(`<circle cx="${cx}" cy="${mid}" r="6" fill="var(--bg)" stroke="${c}" stroke-width="2.5"/><circle cx="${cx}" cy="${mid}" r="2.5" fill="${c}" stroke="none"/>`);
  } else if (commit.p.length > 1) {
    parts.push(`<circle cx="${cx}" cy="${mid}" r="4.5" fill="var(--bg)" stroke="${c}" stroke-width="2.5"/>`);
  } else {
    parts.push(`<circle cx="${cx}" cy="${mid}" r="4.5" fill="${c}" stroke="var(--bg)" stroke-width="1.5"/>`);
  }
  return `<svg width="${w}" height="${ROW_H}" fill="none" stroke-width="2" stroke-linecap="round">${parts.join('')}</svg>`;
}
