/**
 * GDScript signal dispatch: `sig.emit(…)` runs every handler `sig.connect(h)`
 * registered.
 *
 * Resolution already links both ends onto the signal's declaration (a `field`
 * node): the emitting function `references` it, and so does the function that
 * connects it — which, at the same line and column, also `references` the
 * handler (`Bus.map_changed.connect(_on_changed)`). This pass joins the two: one
 * heuristic `calls` edge from each emitter to each handler connected to that
 * very signal declaration, with the connect site as `registeredAt`.
 *
 * A lambda handler (`sig.connect(func(): close())`) has no node: its calls are
 * the connecting function's. The emitter gets an edge to each method the
 * lambda's text calls instead, as those are what the signal runs.
 */
import type { Edge, Node } from '../types';
import type { QueryBuilder } from '../db/queries';
import type { ResolutionContext } from './types';
import type { MaybeYield } from './cooperative-yield';

// Read at the reference's own position: the `emit(` / `connect(` call it was filed for.
const EMIT_RE = /^(?:emit|emit_signal)\s*\(/;
const CONNECT_RE = /^connect\s*\(/;
/** Lines read of one connect call, looking for its closing parenthesis. */
const MAX_CONNECT_LINES = 2000;

interface Span { fromLine: number; fromCol: number; toLine: number; toCol: number }

const inSpan = (s: Span, line: number, col: number): boolean =>
  (line > s.fromLine || (line === s.fromLine && col >= s.fromCol)) &&
  (line < s.toLine || (line === s.toLine && col < s.toCol));

/**
 * The arguments of the `connect(` at `line` (1-based) and `col`, when the first
 * is a lambda, with those of each `connect(func …)` inside it: that one's
 * lambda is only registered there, and runs on its own signal.
 */
function lambdaHandler(lines: readonly string[], line: number, col: number): { span: Span; nested: Span[] } | null {
  const open: Array<{ line: number; col: number; lambda: boolean }> = [];
  const nested: Span[] = [];
  let quote = '';
  const last = Math.min(lines.length, line - 1 + MAX_CONNECT_LINES);
  for (let l = line - 1; l < last; l++) {
    const text = lines[l]!;
    for (let i = l === line - 1 ? col : 0; i < text.length; i++) {
      const ch = text[i]!;
      if (quote) {
        if (ch === '\\') i++;
        else if (text.startsWith(quote, i)) {
          i += quote.length - 1;
          quote = '';
        }
        continue;
      }
      if (ch === '#') break;
      if (ch === '"' || ch === "'") {
        quote = text.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
        i += quote.length - 1;
      } else if (ch === '(' || ch === '[' || ch === '{') {
        const first = text.slice(i + 1).trim() || (lines[l + 1] ?? '').trim();
        const lambda = ch === '(' && /\bconnect\s*$/.test(text.slice(0, i)) && /^func\b/.test(first);
        if (open.length === 0 && !lambda) return null;
        open.push({ line: l + 1, col: i + 1, lambda });
      } else if (ch === ')' || ch === ']' || ch === '}') {
        const start = open.pop();
        if (!start) return null;
        const span: Span = { fromLine: start.line, fromCol: start.col, toLine: l + 1, toCol: i };
        if (open.length === 0) return { span, nested };
        if (start.lambda) nested.push(span);
      }
    }
  }
  return null;
}

/** Handlers linked per emitter of one signal. */
const FANOUT_CAP = 512;

export async function gdscriptSignalEdges(q: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  const edges: Edge[] = [];
  const seen = new Set<string>();
  const linesOf = (node: Node): readonly string[] =>
    ctx.getFileLines?.(node.filePath) ?? ctx.readFile(node.filePath)?.split(/\r?\n/) ?? [];
  let scanned = 0;
  for (const signal of ctx.getNodesByKind('field')) {
    if (signal.language !== 'gdscript') continue;
    if ((++scanned & 63) === 0) await onYield();
    const incoming = q.getIncomingEdges(signal.id, ['references']);
    if (incoming.length < 2) continue;
    const emitters = new Map<string, { node: Node; line: number }>();
    const handlers: Array<{ handler: Node; at: string }> = [];
    for (const e of incoming) {
      const source = ctx.getNodeById?.(e.source);
      if (!source || e.line === undefined) continue;
      const text = (linesOf(source)[e.line - 1] ?? '').slice(e.column ?? 0);
      if (EMIT_RE.test(text) && (source.kind === 'method' || source.kind === 'function') && !emitters.has(source.id)) {
        emitters.set(source.id, { node: source, line: e.line });
      }
      if (!CONNECT_RE.test(text)) continue;
      for (const out of q.getOutgoingEdges(source.id, ['references'])) {
        // The handler is filed at the connect's own position: two connects
        // on one line keep their own handlers.
        if (out.line !== e.line || out.column !== e.column || out.target === signal.id) continue;
        const handler = ctx.getNodeById?.(out.target);
        if (handler && handler.kind === 'method' && handler.language === 'gdscript') {
          handlers.push({ handler, at: `${source.filePath}:${e.line}` });
        }
      }
      const lambda = lambdaHandler(linesOf(source), e.line, e.column ?? 0);
      if (!lambda) continue;
      for (const out of q.getOutgoingEdges(source.id, ['calls'])) {
        if (out.provenance === 'heuristic' || out.line === undefined || out.column === undefined) continue;
        if (!inSpan(lambda.span, out.line, out.column) || lambda.nested.some((s) => inSpan(s, out.line!, out.column!))) continue;
        const handler = ctx.getNodeById?.(out.target);
        if (handler && handler.kind === 'method' && handler.language === 'gdscript') {
          handlers.push({ handler, at: `${source.filePath}:${e.line}` });
        }
      }
    }
    for (const { node: emitter, line } of emitters.values()) {
      let added = 0;
      for (const { handler, at } of handlers) {
        if (added >= FANOUT_CAP || handler.id === emitter.id) continue;
        const key = `${emitter.id}>${handler.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        edges.push({
          source: emitter.id,
          target: handler.id,
          kind: 'calls',
          line,
          provenance: 'heuristic',
          metadata: { synthesizedBy: 'gdscript-signal', via: signal.name, registeredAt: at },
        });
        added++;
      }
    }
  }
  return edges;
}
