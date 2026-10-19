/**
 * GDScript signal dispatch: `sig.emit(…)` runs every handler `sig.connect(h)`
 * registered.
 *
 * Resolution already links both ends onto the signal's declaration (a `field`
 * node): the emitting function `references` it, and so does the function that
 * connects it — which, on the same line, also `references` the handler
 * (`Bus.map_changed.connect(_on_changed)`). This pass joins the two: one
 * heuristic `calls` edge from each emitter to each handler connected to that
 * very signal declaration, with the connect site as `registeredAt`.
 */
import type { Edge, Node } from '../types';
import type { QueryBuilder } from '../db/queries';
import type { ResolutionContext } from './types';
import type { MaybeYield } from './cooperative-yield';

const EMIT_RE = /\b(?:emit|emit_signal)\s*\(/;
const CONNECT_RE = /\bconnect\s*\(/;
const FANOUT_CAP = 64;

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
    const emitters = new Map<string, Node>();
    const handlers: Array<{ handler: Node; at: string }> = [];
    for (const e of incoming) {
      const source = ctx.getNodeById?.(e.source);
      if (!source || e.line === undefined) continue;
      const text = lineOf(source, e.line);
      if (EMIT_RE.test(text) && (source.kind === 'method' || source.kind === 'function')) emitters.set(source.id, source);
      if (!CONNECT_RE.test(text)) continue;
      for (const out of q.getOutgoingEdges(source.id, ['references'])) {
        if (out.line !== e.line || out.target === signal.id) continue;
        const handler = ctx.getNodeById?.(out.target);
        if (handler && handler.kind === 'method' && handler.language === 'gdscript') {
          handlers.push({ handler, at: `${source.filePath}:${e.line}` });
        }
      }
    }
    let added = 0;
    for (const emitter of emitters.values()) {
      for (const { handler, at } of handlers) {
        if (added >= FANOUT_CAP || handler.id === emitter.id) continue;
        const key = `${emitter.id}>${handler.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        edges.push({
          source: emitter.id,
          target: handler.id,
          kind: 'calls',
          provenance: 'heuristic',
          metadata: { synthesizedBy: 'gdscript-signal', via: signal.name, registeredAt: at },
        });
        added++;
      }
    }
  }
  return edges;
}
