import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import width from 'string-width';
import wrap from 'wrap-ansi';
import { redactProviderInput } from './prefs.js';

const tint = n => text => `\x1b[38;5;${n}m${text}\x1b[0m`;
const cyan = tint(81), purple = tint(141), blue = tint(111), mint = tint(79);
const muted = tint(246), edge = tint(60), gold = tint(222), red = tint(210);
const bold = text => `\x1b[1m${text}\x1b[22m`;
const split = (text, columns, wordWrap = false) => wrap(text, columns, { hard: true, trim: false, wordWrap }).split('\n');
const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function clean(text) {
  return stripVTControlCharacters(String(text)).replace(/\r\n?/g, '\n').replaceAll('\t', '    ')
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');
}

function fit(line, columns) {
  if (width(line) <= columns) return line;
  return split(line, Math.max(1, columns - 1))[0] + '…';
}

function between(left, right, cols) {
  const gap = cols - width(left) - width(right);
  return gap > 0 ? left + ' '.repeat(gap) + right : fit(left, cols);
}

export function formatCwd(dir = process.cwd(), home = homedir()) {
  const abs = resolve(dir || process.cwd());
  const normalizedHome = resolve(home);
  if (abs === normalizedHome) return '~';
  return abs.startsWith(`${normalizedHome}/`) ? `~${abs.slice(normalizedHome.length)}` : abs;
}

function fitPath(label, maxCols) {
  if (width(label) <= maxCols) return label;
  if (maxCols <= 1) return '…'.slice(0, Math.max(0, maxCols));
  const parts = [...segments.segment(label)].map(part => part.segment);
  let tail = '';
  let used = 1;
  for (let i = parts.length - 1; i >= 0; i--) {
    const size = width(parts[i]);
    if (used + size > maxCols) break;
    tail = parts[i] + tail;
    used += size;
  }
  return `…${tail}`;
}

export function scrollbarLayout(room, total, visible, position) {
  if (room < 2 || total <= visible) return null;
  const maxPos = total - visible;
  const thumbSize = Math.max(1, Math.min(room - 1, Math.round(room * visible / total)));
  const ratio = Math.min(1, Math.max(0, position / maxPos));
  const thumbTop = Math.round((room - thumbSize) * ratio);
  const cells = Array.from({ length: room }, (_, row) =>
    row >= thumbTop && row < thumbTop + thumbSize ? cyan('┃') : edge('│'));
  return { thumbTop, thumbSize, cells };
}

export function scrollbarTrack(room, total, visible, position) {
  return scrollbarLayout(room, total, visible, position)?.cells ?? null;
}

function inline(line) {
  return line.replace(/`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g,
    (_, code, strong, label, url) => code ? gold(code) : strong ? bold(strong) : `${blue(label)} ${muted(url)}`);
}

function codeLine(line) {
  if (/^[+-]/.test(line)) return (line[0] === '+' ? mint : red)(line);
  return line.replace(/("[^"]*"|'[^']*'|`[^`]*`)|(\b(?:const|let|function|async|await|if|else|return|import|from|def|class|for|in|true|false|null|export)\b)|(\b\d+\b)|(\/\/.*$|^ *#.*$)/g,
    (value, string, keyword, number) => (string ? mint : keyword ? purple : number ? gold : muted)(value));
}

export function markdown(text, cols) {
  let code = false;
  return clean(text).split('\n').flatMap(line => {
    if (/^ *```/.test(line)) {
      code = !code;
      return [code ? blue(`╭─ ${line.replace(/^ *```/, '') || 'code'}`) : edge('╰────')];
    }
    if (code) return split(codeLine(line), cols - 2).map(s => edge('│ ') + s);
    if (/^#{1,6} /.test(line)) return split(cyan(bold(inline(line.replace(/^#+ /, '')))), cols);
    if (/^> /.test(line)) return split(muted(line.replace(/^> /, '│ ')), cols);
    return split(inline(line.replace(/^(\s*)[-*] /, `$1${cyan('•')} `)), cols, true);
  });
}

// Keep caret positions in UTF-16 offsets but measure terminal columns in cells.
export function layoutInput(text, caret, columns) {
  const rows = [''];
  let x = 0, cursorX = 0, cursorY = 0;
  for (const { segment, index } of segments.segment(text)) {
    const size = width(segment);
    if (segment !== '\n' && x + size > columns) {
      rows.push('');
      x = 0;
    }
    if (index === caret) {
      cursorX = x;
      cursorY = rows.length - 1;
    }
    if (segment === '\n') {
      rows.push('');
      x = 0;
    } else {
      rows[rows.length - 1] += segment;
      x += size;
    }
  }
  if (caret === text.length) {
    if (x === columns) { rows.push(''); x = 0; }
    cursorX = x;
    cursorY = rows.length - 1;
  }
  return { rows, cursorX, cursorY };
}

function welcome(cols, height) {
  const title = [
    ' █▀▀█  █▀▀▀  █▀▀▀  █▄  █  ▀█▀   █▀▀█  █▀▀▀',
    ' █▄▄█  █ ▀█  █▀▀   █ █ █   █    █  █  ▀▀▀█',
    ' █  █  ▀▀▀▀  ▀▀▀▀  █  ▀█   ▀    ▀▀▀▀  ▀▀▀▀',
  ];
  const lines = [];
  if (cols >= 52 && height >= 13) {
    lines.push('', ...title.map((line, i) => `  ${[cyan, blue, purple][i](line)}`), '');
  }
  lines.push(`   ${bold('What would you like to do?')}`, '');
  const tips = [
    ['Build', 'Create a Python project and run its tests'],
    ['Explore', 'List my private repositories'],
    ['Continue', 'Resume last session'],
  ];
  for (const [name, example] of tips) lines.push(`   ${cyan(name.padEnd(11))}${muted(example)}`);
  if (height > lines.length + 2) lines.push('', `   ${muted('Any language works. Type ')}${cyan('/')}${muted(' to explore actions.')}`);
  return lines.slice(0, height);
}

function entryRows(item, cols, expanded) {
  if (item.cached?.cols === cols && item.cached.expanded === expanded && item.cached.text === item.text) return item.cached.lines;
  const text = clean(item.text);
  let lines;
  if (item.kind === 'meta') lines = [`    ${muted(text)}`];
  else if (item.kind === 'tool') {
    lines = [`    ${text.startsWith('✓') ? mint(text) : red(text)}`];
    if (expanded && item.detail) lines.push(...split(clean(item.detail), cols - 6).map(s => muted(`    └ ${s}`)));
  } else {
    const [name, color] = {
      user: ['You', purple], agent: ['AgentOS', cyan], local: ['Local', mint],
      question: ['Your input', gold], error: ['Attention', red],
    }[item.kind];
    const body = item.kind === 'agent' ? markdown(text, cols - 4) : split(text, cols - 4, item.kind !== 'question');
    lines = ['', ` ${color('◆ ' + bold(name))}  ${muted(item.time)}`, ...body.map(line => ` ${edge('│')}  ${line}`)];
  }
  item.cached = { cols, expanded, text: item.text, lines };
  return lines;
}

function pickerRows(picker, cols, height) {
  const { title, items, index } = picker;
  const count = Math.min(height - 1, 8);
  const start = Math.max(0, Math.min(index - Math.floor(count / 2), items.length - count));
  const rows = [between(` ${bold(cyan(title))}`, muted('↑↓ select   Enter choose   Esc back '), cols)];
  if (!items.length) rows.push(muted('   No matches'));
  items.slice(start, start + count).forEach(({ label, detail }, i) => {
    const selected = start + i === index;
    const title = fit(clean(label).replaceAll('\n', ' '), cols - 6);
    const room = Math.max(0, cols - width(title) - 8);
    const info = room ? fit(clean(detail ?? '').replaceAll('\n', ' '), room) : '';
    const line = between(title, info, cols - 6);
    rows.push(selected ? ` ${cyan('›')} \x1b[48;5;24;97m ${line} \x1b[0m` : `    ${muted(line)}`);
  });
  return rows;
}

function chatFrame(state, columns, height) {
  const cols = Math.max(20, columns - 1);
  const { entries, picker, busy, asking, scroll, expanded, model, context, status, draft, caret } = state;
  const visibleDraft = redactProviderInput(draft, { preserveLength: true });
  const input = layoutInput(visibleDraft, caret, cols - 7);
  const visible = Math.min(input.rows.length, Math.max(1, Math.min(7, Math.floor(height / 4))));
  const top = Math.max(0, input.cursorY - visible + 1);
  const modelLabel = state.effort && state.effort !== 'auto' ? `${blue(model)}${muted(`·${state.effort}`)}` : blue(model);
  const harnessLabel = state.harness ? `${purple(state.harness === 'freehand' ? 'FreeHand' : 'Standard')}  ` : '';
  const sandboxDisabled = state.sandboxEnabled === false || /disabled|no sandbox/i.test(state.sandbox || '');
  const sandboxText = state.sandbox || (sandboxDisabled ? 'Sandbox (disabled)' : 'Sandbox');
  const sandboxLabel = sandboxDisabled ? red(sandboxText) : mint(sandboxText);
  const essentialRight = `${sandboxLabel}  ${gold(state.permission)} `;
  const rightCandidates = [
    `${modelLabel}   ${harnessLabel}${essentialRight}`,
    `${modelLabel}  ${essentialRight}`,
    essentialRight,
  ];
  const brand = ` ${cyan('◆')} ${bold('AgentOS')}`;
  const versionText = state.version ? ` ${muted(clean(state.version))}` : '';
  const rightHeader = rightCandidates.find(candidate => width(brand) + 2 + width(candidate) <= cols) ?? essentialRight;
  const leftBudget = cols - width(rightHeader) - 2;
  let leftHeader = brand;
  if (versionText && width(brand + versionText) <= leftBudget) {
    leftHeader += versionText;
  }
  const cwdText = clean(formatCwd(state.cwd)).replaceAll('\n', ' ');
  const cwdBudget = leftBudget - width(leftHeader) - 2;
  if (cwdBudget >= 6) {
    leftHeader += `  ${muted(fitPath(cwdText, cwdBudget))}`;
  }
  const brandRoom = cols - width(essentialRight) - 1;
  const header = width(leftHeader) + width(rightHeader) < cols
    ? between(leftHeader, rightHeader, cols)
    : (width(essentialRight) <= cols
      ? (brandRoom >= 3
        ? between(fit(brand, brandRoom), essentialRight, cols)
        : ' '.repeat(cols - width(essentialRight)) + essentialRight)
      : fit(essentialRight, cols));
  const lines = [header, edge('─'.repeat(cols))];
  const room = Math.max(1, height - visible - 6);
  const options = picker && room >= 4 ? pickerRows(picker, cols, Math.min(room, 9)) : [];
  const available = room - options.length;
  let body = [];
  // Keep the same transcript rows on screen as new output streams below them.
  const anchor = scroll > 0 && state.anchor;
  const anchorIndex = anchor ? entries.lastIndexOf(anchor.entry) : -1;
  let requested = scroll;
  for (let i = entries.length - 1; i >= 0 && (i >= anchorIndex && anchorIndex >= 0 || body.length < available + requested); i--) {
    body = entryRows(entries[i], cols, expanded).concat(body);
    if (i === anchorIndex && anchor.cols === cols) requested += body.length - anchor.rows;
  }
  const offset = Math.max(0, Math.min(requested, body.length - available));
  if (!entries.length && !picker) body = welcome(cols, available);
  const end = body.length - offset;
  lines.push(...body.slice(Math.max(0, end - available), end));
  while (lines.length < 2 + available) lines.push('');
  lines.push(...options);
  const statusText = asking ? gold('●  Waiting for you') : busy ? cyan(`${state.spinner}  ${status}  ${state.elapsed}s`) :
    `${mint('●')}  ${muted('Ready')}`;
  const right = offset ? gold(`↑ ${offset} lines · End to follow`) :
    muted([state.mode !== 'interactive' && state.mode, context, expanded ? 'Details on' : '', state.lastUsed].filter(Boolean).join('  ·  '));
  lines.push(between(` ${statusText}`, `${right} `, cols));
  const border = asking ? gold : picker ? purple : cyan;
  lines.push(border('╭' + '─'.repeat(cols - 2) + '╮'));
  const row = lines.length + input.cursorY - top + 1;
  input.rows.slice(top, top + visible).forEach((line, i) => {
    const hint = picker ? 'Filter…' : asking ? 'Your answer…' : busy ? 'Draft your next request…' : 'Ask anything…';
    const value = draft ? line : muted(fit(hint, cols - 7));
    const prompt = i + top === 0 ? (asking ? '›' : '❯') : '·';
    lines.push(between(`${border('│')} ${border(prompt)} ${value}`, border('│'), cols));
  });
  lines.push(border('╰' + '─'.repeat(cols - 2) + '╯'));
  const hints = picker ? '↑↓ choose   Tab complete   Enter run   Esc back   PgUp/PgDn page' :
    busy ? 'Ctrl+C stop   PgUp/PgDn scroll   Ctrl+O tools' :
    'F1 actions   F8 Canvas   Ctrl+R history   Alt+Enter newline   Ctrl+O tools   Ctrl+D exit';
  lines.push(muted(` ${hints}`));
  const tail = entries.at(-1);
  return { lines: lines.map(s => fit(s, Math.max(1, columns - 1))), row, col: input.cursorX + 5, offset,
    anchor: offset && tail ? { entry: tail, rows: tail.cached.lines.length, cols } : undefined };
}

function raster({ w, h }, rgba, cols, rows, ready) {
  const scale = ready ? 1 : Math.min(cols / w, rows * 2 / h);
  const size = Math.max(1, Math.round(w * scale));
  const count = Math.max(1, Math.round(h * scale / 2));
  const color = (x, y) => {
    const i = 4 * (Math.floor(y * h / (count * 2)) * w + Math.floor(x * w / size));
    return `${rgba[i]};${rgba[i + 1]};${rgba[i + 2]}`;
  };
  return Array.from({ length: count }, (_, y) => {
    let line = ' '.repeat(Math.floor((cols - size) / 2));
    for (let x = 0; x < size; x++) line += `\x1b[38;2;${color(x, y * 2)};48;2;${color(x, y * 2 + 1)}m▀`;
    return line + '\x1b[0m';
  });
}

function padRow(line, cols) {
  const fitted = fit(line, cols);
  return fitted + ' '.repeat(Math.max(0, cols - width(fitted)));
}

function layoutTextRows(content, cols) {
  let body;
  if (['.md', '.markdown'].includes(content.ext)) {
    body = markdown(content.text, cols);
  } else {
    body = clean(content.text).split('\n').flatMap((line, i) =>
      split(codeLine(line), Math.max(4, cols - 6)).map((part, j) => muted(j ? '      ' : `${String(i + 1).padStart(5)} `) + part));
  }
  if (content.truncated) body.push(gold('Preview limited to 64 KiB'));
  return body;
}

function canvasRows(canvas, cols, height, view, start = 1) {
  const { content, files, follow } = canvas;
  const room = height - 4;
  canvas.cols = cols;
  canvas.contentCols = cols;
  canvas.rows = room;
  const { web } = canvas;
  if (web) web.resize(canvas.webSize(cols, room));
  const name = clean(content?.path || 'No recent files').replaceAll('\n', ' ');
  const index = files.indexOf(content?.path);
  const label = index >= 0 ? `${index + 1}/${files.length}` : '';
  const lines = [
    between(cyan(bold('Canvas')), web ? gold(web.focused ? '● Browser focus' : 'Browser') : follow ? mint('● Live') : purple('Pinned'), cols),
    between(fit(name, Math.max(5, cols - width(label) - 1)), muted(label), cols),
    edge('─'.repeat(cols)),
  ];
  let body, picture, scrollbar = null, contentCols = cols, htmlScrollPct = null;
  if (web && !web.picture) {
    body = split(clean(web.status), cols, true);
    lines[2] = gold('Local HTML · JavaScript');
  } else if (!content || content.message) {
    body = split(clean(content?.message || 'Waiting for workspace files. Use /preview path to select one.'), cols, true);
  } else if (content.image) {
    const initialMetrics = !web && content.html ? canvas.htmlMetrics(cols, room) : null;
    const htmlScrollable = Boolean(initialMetrics && initialMetrics.maxTop > 0 && cols >= 8 && room >= 2);
    contentCols = htmlScrollable ? cols - 1 : cols;
    canvas.contentCols = contentCols;
    const metrics = !web && content.html ? canvas.htmlMetrics(contentCols, room) : null;
    if (htmlScrollable && metrics?.maxTop > 0) {
      scrollbar = scrollbarLayout(room, metrics.height, metrics.cropH, Math.round(metrics.maxTop * canvas.scrollY));
      htmlScrollPct = `${Math.round(canvas.scrollY * 100)}%`;
    }
    const track = scrollbar?.cells ?? null;
    picture = web ? web.picture : canvas.viewport(contentCols, room);
    const imageFrame = picture.frames[canvas.frameIndex];
    if (imageFrame.sixel) {
      const w = Math.ceil(picture.w / canvas.cell.width);
      const h = Math.ceil(picture.h / canvas.cell.height);
      if (web && (w > contentCols || h > room)) return [...lines, muted('Resizing…'), ...Array(room).fill('')];
      const col = start + Math.floor((contentCols - w) / 2);
      const row = !web && content.html ? 4 : 4 + Math.floor((room - h) / 2);
      if (web) view.webArea = { x: col, y: row, width: w, height: h };
      view.graphic = {
        col, row, first: 3, last: 3 + room, data: imageFrame.sixel,
        geometry: [row, col, start, height, contentCols, picture.w, picture.h].join(':'),
        ...(track ? { right: { col: start + cols - 1, cells: track } } : {}),
      };
      body = track ? track.map(cell => ' '.repeat(contentCols) + cell) : [];
    } else {
      if (imageFrame.cols !== contentCols || imageFrame.room !== room) {
        imageFrame.rows = raster(picture, imageFrame.rgba, contentCols, room, web ? picture.w <= contentCols && picture.h <= room * 2 : canvas.picture);
        imageFrame.cols = contentCols;
        imageFrame.room = room;
      }
      const top = !web && content.html ? 0 : Math.floor((room - imageFrame.rows.length) / 2);
      const rawRows = Array(top).fill('').concat(imageFrame.rows);
      body = track
        ? Array.from({ length: room }, (_, i) => padRow(rawRows[i] || '', contentCols) + track[i])
        : rawRows;
      if (web) {
        const w = Math.min(contentCols, picture.w);
        view.webArea = { x: start + Math.floor((contentCols - w) / 2), y: 4 + top, width: w, height: imageFrame.rows.length };
      }
    }
    const info = [content.html && 'HTML', imageFrame.sixel ? 'Sixel' : 'ANSI',
      canvas.zoom === 1 ? (content.html ? 'Fit width' : 'Fit') : `${Math.round(canvas.zoom * 100)}%`,
      htmlScrollPct,
      picture.pages > 1 && (picture.frames.length === 1 ? 'Still' : canvas.paused ? 'Paused' : 'Playing')].filter(Boolean);
    lines[2] = web ? gold(canvas.webDirty ? 'Page changed · F5 reload' :
      web.focused ? 'JS on · Esc to chat' : 'JS on · Click to focus') : blue(info.join(' · '));
  } else {
    if (content.cache?.cols !== cols || content.cache.room !== room) {
      let rows = layoutTextRows(content, cols);
      let textCols = cols;
      const scrollable = rows.length > room && cols >= 8 && room >= 2;
      if (scrollable) {
        textCols = cols - 1;
        rows = layoutTextRows(content, textCols);
      }
      content.cache = { cols, contentCols: textCols, room, rows, scrollable };
    }
    body = content.cache.rows;
    contentCols = content.cache.contentCols;
    canvas.contentCols = contentCols;
    canvas.offset = Math.min(canvas.offset, Math.max(0, body.length - room));
    if (content.cache.scrollable) {
      scrollbar = scrollbarLayout(room, body.length, room, canvas.offset);
    }
  }
  const track = scrollbar?.cells ?? null;
  if (scrollbar) {
    view.canvasScrollArea = {
      x: start + cols - 1, top: 4, bottom: 3 + room, room,
      thumbTop: scrollbar.thumbTop, thumbSize: scrollbar.thumbSize,
    };
  }
  if (!content?.image) {
    canvas.offset = Math.min(canvas.offset, Math.max(0, body.length - room));
    const slice = body.slice(canvas.offset, canvas.offset + room);
    if (track) {
      lines.push(...Array.from({ length: room }, (_, i) => padRow(slice[i] || '', contentCols) + track[i]));
    } else {
      lines.push(...slice);
    }
  } else {
    lines.push(...body.slice(0, room));
  }
  while (lines.length < height - 1) lines.push('');
  const size = content?.image && (htmlScrollPct ? `${htmlScrollPct} · ${content.image.width}×${content.image.height}` : `${content.image.width}×${content.image.height}`);
  const hint = web ? 'F4 stop  F5 reload  F10 size' :
    content?.html ? (canvas.fullscreen ? 'Esc back  ↑↓/PgUp/Dn scroll  +/- zoom  0 fit' : 'Scroll move  F4 run JS  F10 size') :
    canvas.fullscreen ? (picture ? 'Esc back  +/- zoom  0 fit  Arrows pan  Space pause' : 'Esc back  ↑↓ scroll')
      : 'F10 expand  F7/9 files';
  lines.push(between(muted(hint), muted(canvas.warning || size || `${canvas.offset + 1}/${body.length}`), cols));
  return lines.map(line => fit(line, cols));
}

export function frame(state, columns, height) {
  if (!state.canvas?.visible) return chatFrame(state, columns, height);
  if (state.canvas.fullscreen && columns >= 24 && height >= 8) {
    const view = { row: 1, col: 1, offset: state.scroll, anchor: state.anchor, canvasArea: { x: 1, bottom: height } };
    view.lines = canvasRows(state.canvas, columns - 1, height, view);
    return view;
  }
  if (columns < 76 || height < 12) {
    if (height < 15 || columns < 24) {
      const view = chatFrame(state, columns, height);
      view.lines[1] = fit(gold(' Widen window for Canvas'), Math.max(1, columns - 1));
      return view;
    }
    const count = Math.floor(height * 0.45);
    const view = chatFrame(state, columns, height - count);
    view.lines.unshift(...canvasRows(state.canvas, columns - 1, count, view));
    view.row += count;
    view.canvasArea = { x: 1, bottom: count };
    return view;
  }
  const right = Math.max(26, Math.min(columns - 35, Math.round(columns * state.canvas.ratio)));
  const left = columns - right - 3;
  const view = chatFrame(state, left + 1, height);
  const panel = canvasRows(state.canvas, right - 1, height, view, left + 4);
  const pane = view.lines.map((line, i) => line + ' '.repeat(Math.max(0, left - width(line))) +
    (i === Math.floor(height / 2) ? cyan(' ┃ ') : edge(' │ ')));
  if (view.graphic) view.graphic.left = pane;
  view.lines = pane.map((line, i) => line + panel[i]);
  view.canvasArea = { x: left + 2, bottom: height, divider: left + 2 };
  return view;
}
