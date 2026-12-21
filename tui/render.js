import { stripVTControlCharacters } from 'node:util';
import width from 'string-width';
import wrap from 'wrap-ansi';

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

export function frame(state, columns, height) {
  const cols = Math.max(20, columns - 1);
  const { entries, picker, busy, asking, scroll, expanded, model, context, status, draft, caret } = state;
  const input = layoutInput(draft, caret, cols - 7);
  const visible = Math.min(input.rows.length, Math.max(1, Math.min(7, Math.floor(height / 4))));
  const top = Math.max(0, input.cursorY - visible + 1);
  const header = between(` ${cyan('◆')} ${bold('AgentOS')}  ${muted(cols >= 60 ? '~/workspace' : '')}`,
    `${blue(model)}   ${mint(state.sandbox)}  ${gold(state.permission)} `, cols);
  const lines = [header, edge('─'.repeat(cols))];
  const room = Math.max(1, height - visible - 6);
  const options = picker && room >= 4 ? pickerRows(picker, cols, Math.min(room, 9)) : [];
  const available = room - options.length;
  let body = [];
  for (let i = entries.length - 1; i >= 0 && body.length < available + scroll; i--) {
    body = entryRows(entries[i], cols, expanded).concat(body);
  }
  const offset = Math.min(scroll, Math.max(0, body.length - available));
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
    'F1 actions   Ctrl+R history   Alt+Enter newline   Ctrl+O tools   Ctrl+D exit';
  lines.push(muted(` ${hints}`));
  return { lines: lines.map(s => fit(s, Math.max(1, columns - 1))), row, col: input.cursorX + 5, offset };
}
