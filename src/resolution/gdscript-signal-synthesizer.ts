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
 */
import type { Edge, Node } from '../types';
import type { QueryBuilder } from '../db/queries';
import type { ResolutionContext } from './types';
import type { MaybeYield } from './cooperative-yield';

// Read at the reference's own position: the `emit(` / `connect(` call it was filed for.
const EMIT_RE = /^(?:emit|emit_signal)\s*\(/;
const CONNECT_RE = /^connect\s*\(/;
/** Handlers linked per emitter of one signal. */
const FANOUT_CAP = 512;

export async function gdscriptSignalEdges(q: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  const edges: Edge[] = [];
  const seen = new Set<string>();
  const lineOf = (node: Node, line: number): string =>
    (ctx.getFileLines?.(node.filePath) ?? ctx.readFile(node.filePath)?.split(/\r?\n/))?.[line - 1] ?? '';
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
      const text = lineOf(source, e.line).slice(e.column ?? 0);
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
