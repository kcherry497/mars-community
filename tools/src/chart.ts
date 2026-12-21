import { ToolError } from "./errors.ts";

export interface ChartSeries {
  name: string;
  values: number[];
}

export interface ChartSpec {
  type: "bar" | "line" | "pie";
  title?: string;
  labels: string[];
  series: ChartSeries[];
  width?: number;
  height?: number;
  y_label?: string;
}

// Validated categorical order (light surface), assigned in fixed order, never cycled.
const PALETTE = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"] as const;
const INK = "#191919";
const INK_2 = "#666666";
const GRID = "#e6e6e6";
const MAX_LABELS = 500;
const FONT = `font-family="DejaVu Sans"`;

function colour(i: number): string {
  return PALETTE[i] ?? INK_2;
}

function esc(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const fmt = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const fmtCompact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
function formatNumber(v: number): string {
  return Math.abs(v) >= 10_000 ? fmtCompact.format(v) : fmt.format(v);
}

export function validateChart(spec: ChartSpec): void {
  const n = spec.labels.length;
  if (n < 1 || n > MAX_LABELS) throw new ToolError(`labels must have 1..${MAX_LABELS} entries`);
  if (spec.series.length < 1) throw new ToolError("series must not be empty");
  if (spec.type !== "pie" && spec.series.length > PALETTE.length) {
    throw new ToolError(`at most ${PALETTE.length} series are supported; fold the rest into "Other" or split the chart`);
  }
  for (const s of spec.series) {
    if (s.values.length !== n) {
      throw new ToolError(`series "${truncate(s.name, 40)}" has ${s.values.length} values but there are ${n} labels`);
    }
    if (!s.values.every(Number.isFinite)) throw new ToolError(`series "${truncate(s.name, 40)}" has a non-finite value`);
  }
  if (spec.type === "pie") {
    const [only] = spec.series;
    if (spec.series.length !== 1 || !only) throw new ToolError("a pie chart takes exactly one series");
    if (only.values.some((v) => v < 0)) throw new ToolError("pie values must be ≥ 0");
    if (only.values.reduce((a, b) => a + b, 0) <= 0) throw new ToolError("pie values must sum to more than 0");
  }
}

/** Round step to 1/2/2.5/5 × 10^k and extend the domain to whole ticks, always including 0. */
function niceTicks(min: number, max: number, target = 5): number[] {
  const lo = Math.min(0, min);
  let hi = Math.max(0, max);
  if (hi === lo) hi = lo + 1;
  const raw = (hi - lo) / target;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 2.5, 5, 10].find((m) => m * mag >= raw) ?? 10) * mag;
  const ticks: number[] = [];
  for (let v = Math.floor(lo / step) * step; v <= hi + step * 1e-9; v += step) ticks.push(Math.round(v / step) * step);
  if ((ticks.at(-1) ?? 0) < hi) ticks.push((ticks.at(-1) ?? 0) + step);
  return ticks;
}

interface Frame {
  width: number;
  height: number;
  top: number;
  parts: string[];
}

function startFrame(spec: ChartSpec, legendNames: string[]): Frame {
  const width = spec.width ?? 960;
  const height = spec.height ?? 540;
  const parts: string[] = [`<rect width="${width}" height="${height}" fill="#ffffff"/>`];
  let top = 20;
  if (spec.title) {
    parts.push(`<text x="${width / 2}" y="34" text-anchor="middle" ${FONT} font-size="20" font-weight="bold" fill="${INK}">${esc(truncate(spec.title, 90))}</text>`);
    top = 52;
  }
  if (legendNames.length > 1) {
    let x = 24;
    let y = top + 8;
    for (const [i, name] of legendNames.entries()) {
      const label = truncate(name, 28);
      const w = 24 + label.length * 7.5;
      if (x + w > width - 16) {
        x = 24;
        y += 22;
      }
      parts.push(`<rect x="${x}" y="${y - 10}" width="12" height="12" rx="2" fill="${colour(i)}"/>`);
      parts.push(`<text x="${x + 18}" y="${y}" ${FONT} font-size="13" fill="${INK_2}">${esc(label)}</text>`);
      x += w + 16;
    }
    top = y + 20;
  }
  return { width, height, top, parts };
}

function finish(frame: Frame): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${frame.width}" height="${frame.height}" viewBox="0 0 ${frame.width} ${frame.height}">${frame.parts.join("")}</svg>`;
}

/** Bar with 4px rounded data-end; flat at the baseline. */
function barPath(x: number, w: number, yBase: number, yVal: number): string {
  const h = Math.abs(yBase - yVal);
  const r = Math.min(4, w / 2, h);
  if (yVal <= yBase) {
    return `M${x},${yBase}V${yVal + r}Q${x},${yVal} ${x + r},${yVal}H${x + w - r}Q${x + w},${yVal} ${x + w},${yVal + r}V${yBase}Z`;
  }
  return `M${x},${yBase}V${yVal - r}Q${x},${yVal} ${x + r},${yVal}H${x + w - r}Q${x + w},${yVal} ${x + w},${yVal - r}V${yBase}Z`;
}

function axisChart(spec: ChartSpec): string {
  const frame = startFrame(spec, spec.series.map((s) => s.name));
  const { width, height, parts } = frame;
  const n = spec.labels.length;
  const all = spec.series.flatMap((s) => s.values);
  const ticks = niceTicks(Math.min(...all), Math.max(...all));
  const yMin = ticks[0] ?? 0;
  const yMax = ticks.at(-1) ?? 1;

  const left = 24 + (spec.y_label ? 24 : 0) + Math.max(...ticks.map((t) => formatNumber(t).length)) * 8;
  const right = width - 24;
  const plotW = right - left;
  const band = plotW / n;
  const longest = Math.max(...spec.labels.map((l) => Math.min(l.length, 24)));
  const rotate = longest * 7.5 > band - 6;
  const bottom = height - (rotate ? 24 + Math.min(longest, 24) * 5.5 : 40);
  const top = frame.top + 8;
  if (bottom - top < 40 || plotW < 40) throw new ToolError("chart is too small for its labels; increase width/height");
  const y = (v: number): number => bottom - ((v - yMin) / (yMax - yMin)) * (bottom - top);

  for (const t of ticks) {
    parts.push(`<line x1="${left}" x2="${right}" y1="${y(t)}" y2="${y(t)}" stroke="${t === 0 ? INK_2 : GRID}" stroke-width="1"/>`);
    parts.push(`<text x="${left - 8}" y="${y(t) + 4}" text-anchor="end" ${FONT} font-size="12" fill="${INK_2}">${formatNumber(t)}</text>`);
  }
  if (spec.y_label) {
    const cy = (top + bottom) / 2;
    parts.push(`<text x="18" y="${cy}" transform="rotate(-90 18 ${cy})" text-anchor="middle" ${FONT} font-size="13" fill="${INK_2}">${esc(truncate(spec.y_label, 60))}</text>`);
  }
  const labelStep = Math.max(1, Math.ceil((n * 14) / plotW));
  spec.labels.forEach((label, i) => {
    if (i % labelStep !== 0) return;
    const cx = left + band * (i + 0.5);
    const text = esc(truncate(label, 24));
    parts.push(
      rotate
        ? `<text x="${cx}" y="${bottom + 14}" transform="rotate(-40 ${cx} ${bottom + 14})" text-anchor="end" ${FONT} font-size="12" fill="${INK_2}">${text}</text>`
        : `<text x="${cx}" y="${bottom + 20}" text-anchor="middle" ${FONT} font-size="12" fill="${INK_2}">${text}</text>`,
    );
  });

  const base = y(Math.max(yMin, Math.min(0, yMax)));
  if (spec.type === "bar") {
    const group = band * 0.72;
    const barW = Math.max(1, group / spec.series.length - 2);
    spec.series.forEach((s, si) => {
      s.values.forEach((v, i) => {
        const x = left + band * i + (band - group) / 2 + si * (barW + 2) + 1;
        parts.push(`<path d="${barPath(x, barW, base, y(v))}" fill="${colour(si)}"/>`);
      });
    });
  } else {
    const showMarkers = n <= 60;
    spec.series.forEach((s, si) => {
      const pts = s.values.map((v, i) => `${left + band * (i + 0.5)},${y(v)}`);
      parts.push(`<polyline points="${pts.join(" ")}" fill="none" stroke="${colour(si)}" stroke-width="2" stroke-linejoin="round"/>`);
      if (showMarkers) {
        for (const p of pts) {
          const [cx, cy] = p.split(",");
          parts.push(`<circle cx="${cx}" cy="${cy}" r="4" fill="${colour(si)}" stroke="#ffffff" stroke-width="2"/>`);
        }
      }
    });
  }
  return finish(frame);
}

/** More than 8 slices fold the smallest into "Other". */
function pieSlices(labels: string[], values: number[]): { label: string; value: number }[] {
  const slices = labels.map((label, i) => ({ label, value: values[i] ?? 0 })).filter((s) => s.value > 0);
  if (slices.length <= PALETTE.length) return slices;
  slices.sort((a, b) => b.value - a.value);
  const kept = slices.slice(0, PALETTE.length - 1);
  const other = slices.slice(PALETTE.length - 1).reduce((sum, s) => sum + s.value, 0);
  return [...kept, { label: "Other", value: other }];
}

function pieChart(spec: ChartSpec): string {
  const frame = startFrame(spec, []);
  const { width, height, top, parts } = frame;
  const slices = pieSlices(spec.labels, spec.series[0]?.values ?? []);
  const total = slices.reduce((sum, s) => sum + s.value, 0);
  const legendW = Math.min(280, width * 0.4);
  const r = Math.max(20, Math.min((width - legendW - 48) / 2, (height - top - 24) / 2));
  const cx = 24 + r;
  const cy = top + (height - top) / 2;
  let angle = -Math.PI / 2;
  slices.forEach((s, i) => {
    const sweep = (s.value / total) * Math.PI * 2;
    const end = angle + sweep;
    if (sweep >= Math.PI * 2 - 1e-9) {
      parts.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${colour(i)}"/>`);
    } else {
      const large = sweep > Math.PI ? 1 : 0;
      const p = (a: number): string => `${cx + r * Math.cos(a)},${cy + r * Math.sin(a)}`;
      parts.push(`<path d="M${cx},${cy}L${p(angle)}A${r},${r} 0 ${large} 1 ${p(end)}Z" fill="${colour(i)}" stroke="#ffffff" stroke-width="2"/>`);
    }
    angle = end;
  });
  const lx = cx + r + 32;
  slices.forEach((s, i) => {
    const ly = cy - (slices.length * 24) / 2 + i * 24 + 12;
    const pct = `${fmt.format((s.value / total) * 100)}%`;
    parts.push(`<rect x="${lx}" y="${ly - 11}" width="14" height="14" rx="2" fill="${colour(i)}"/>`);
    parts.push(`<text x="${lx + 22}" y="${ly}" ${FONT} font-size="13" fill="${INK}">${esc(truncate(s.label, 26))} <tspan fill="${INK_2}">${pct}</tspan></text>`);
  });
  return finish(frame);
}

export function chartToSvg(spec: ChartSpec): string {
  validateChart(spec);
  return spec.type === "pie" ? pieChart(spec) : axisChart(spec);
}
