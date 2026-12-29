// Primary device attributes: parameter 4 advertises Sixel. XTWINOPS reports
// the pixel dimensions of a cell (16t), or the whole text area (14t).
export const probe = '\x1b[c\x1b[16t\x1b[14t';

export class Graphics {
  constructor(canvas, override = process.env.AGENTOS_SIXEL) {
    this.canvas = canvas;
    this.override = override;
    canvas.sixel = override === '1';
  }

  consume(sequence, cols, rows) {
    if (!sequence) return false;
    if (/^\x1b\[(?:\?|[46];\d)/.test(sequence) && !sequence.endsWith('~')) this.response = '';
    if (this.response === undefined) return false;
    this.response += sequence;
    const raw = this.response;
    if (raw.length < 128 && /^\x1b\[(?:\?|[46];)[\d;]*$/.test(raw)) return true;
    this.response = undefined;
    const da = raw.match(/^\x1b\[\?([\d;]+)c$/);
    const size = raw.match(/^\x1b\[([46]);(\d+);(\d+)t$/);
    if (da && !['0', '1'].includes(this.override)) {
      this.canvas.sixel = da[1].split(';').slice(1).includes('4');
    }
    if (size && (size[1] === '6' || !this.cellReported)) {
      const cell = size[1] === '6';
      const height = Math.floor(Number(size[2]) / (cell ? 1 : rows));
      const width = Math.floor(Number(size[3]) / (cell ? 1 : cols));
      if (width >= 3 && width <= 100 && height >= 6 && height <= 200) {
        this.cellReported = cell;
        this.canvas.cell = { width, height };
      }
    }
    if (da || size) this.canvas.redraw();
    return !!(da || size);
  }
}

// A whole-line erase in the chat pane also erases the right-hand bitmap.
// When its geometry is unchanged, repaint only the text to its left.
export function paintFrame(previous, lines, old, graphic) {
  const reset = old && (!graphic || old.geometry !== graphic.geometry);
  let output = reset ? '\x1b[2J' : '';
  for (const [i, line] of lines.entries()) {
    if (!reset && line === previous[i]) continue;
    if (!reset && old && graphic && i >= graphic.first && i < graphic.last) {
      if (graphic.left) output += `\x1b[${i + 1};1H${graphic.left[i]}`;
      if (graphic.right) {
        const cell = graphic.right.cells[i - graphic.first];
        if (cell !== undefined) output += `\x1b[${i + 1};${graphic.right.col}H${cell}`;
      }
    } else {
      output += `\x1b[${i + 1};1H\x1b[2K${line}`;
    }
  }
  if (graphic && (reset || !old || graphic.data !== old.data)) {
    output += `\x1b[${graphic.row};${graphic.col}H${graphic.data}`;
  }
  return output;
}
