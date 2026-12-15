import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import type { SchemaTable } from "./dbDialect";

interface Name {
  text: string;
  raw: string;
  from: number;
  to: number;
}

interface Source {
  table: SchemaTable;
  qualifier: Name;
  path: Name[];
}

export interface SqlTarget {
  from: number;
  to: number;
  table: SchemaTable;
  column?: string;
}

const identifier = /^(Identifier|QuotedIdentifier|Keyword|Builtin|Type)$/;
const boundary = /^(WHERE|GROUP|ORDER|HAVING|LIMIT|OFFSET|RETURNING|SET|VALUES|ON|USING|UNION|INTERSECT|EXCEPT)$/;
const keyword = (state: EditorState, node: SyntaxNode | null) =>
  node?.name === "Keyword" ? state.sliceDoc(node.from, node.to).toUpperCase() : "";

function nameOf(state: EditorState, node: SyntaxNode): Name {
  const { from, to } = node;
  const raw = state.sliceDoc(from, to);
  const text = node.name === "QuotedIdentifier" ? raw.slice(1, -1).replace(/(["`\]])\1/g, "$1") : raw;
  return { text, raw, from, to };
}

function pathOf(state: EditorState, node: SyntaxNode): Name[] {
  if (identifier.test(node.name)) return [nameOf(state, node)];
  const names: Name[] = [];
  if (node.name === "CompositeIdentifier") {
    for (let part = node.firstChild; part; part = part.nextSibling) {
      if (identifier.test(part.name)) names.push(nameOf(state, part));
    }
  }
  return names;
}

function children(node: SyntaxNode) {
  const nodes: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (!/Comment$/.test(child.name) && child.name !== "(" && child.name !== ")") nodes.push(child);
  }
  return nodes;
}

/** Keep the two sides of a UNION and nested SELECTs separate. Ordinary function
 * parentheses, e.g. count(u.id), still refer to the enclosing query. */
function queryNodes(state: EditorState, at: SyntaxNode, pos: number) {
  const ctes = new Set<string>();
  let nodes: SyntaxNode[] = [];
  for (let scope: SyntaxNode | null = at; scope; scope = scope.parent) {
    if (scope.name !== "Statement" && scope.name !== "Parens") continue;
    const list = children(scope);
    const first = keyword(state, list[0]);
    if (scope.name === "Parens" && first !== "SELECT" && first !== "WITH") continue;
    if (first === "WITH") {
      for (let i = 1; i < list.length && keyword(state, list[i]) !== "SELECT"; i++) {
        if (keyword(state, list[i]) === "AS") {
          const name = list[i - 1].name === "Parens" ? list[i - 2] : list[i - 1];
          if (name) ctes.add(nameOf(state, name).text.toLowerCase());
        }
      }
    }
    if (nodes.length) continue;
    let start = 0;
    for (const [i, n] of list.entries()) {
      if (!/^(UNION|EXCEPT|INTERSECT)$/.test(keyword(state, n))) continue;
      if (n.from >= pos) {
        nodes = list.slice(start, i);
        break;
      }
      start = i + 1;
    }
    if (!nodes.length) nodes = list.slice(start);
  }
  return { nodes, ctes };
}

/** Only bind references to objects in the loaded catalog. A qualifier for another
 * database/schema must never open the same-named table in the current one. */
export function sqlCatalog(tables: SchemaTable[], database: string, postgres: boolean) {
  // PostgreSQL folds only unquoted identifiers. Quoted names are case-sensitive.
  const normalized = (n: Name) => postgres && n.raw !== n.text ? n.text : n.text.toLowerCase();
  const matches = (n: Name, actual: string) => normalized(n) === (postgres ? actual : actual.toLowerCase());
  const byName = new Map(tables.map((t) => [t.name, t]));
  const folded = new Map<string, SchemaTable | null>();
  for (const t of tables) {
    const key = t.name.toLowerCase();
    folded.set(key, folded.has(key) ? null : t);
  }

  function context(state: EditorState, pos: number, side: -1 | 1) {
    const at = syntaxTree(state).resolveInner(pos, side);
    const { nodes, ctes } = queryNodes(state, at, pos);
    const sources: Source[] = [];
    let inFrom = false, unknown = false, declaration = false;
    let clause = "";
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      const word = keyword(state, node);
      const comma = node.name === "Punctuation" && state.sliceDoc(node.from, node.to) === ",";
      const tableStart = /^(FROM|JOIN|UPDATE|INTO)$/.test(word) || (inFrom && comma);
      if (boundary.test(word)) inFrom = false;
      if (node.to <= pos && (tableStart || boundary.test(word) || word === "SELECT")) clause = tableStart ? "FROM" : word;
      if (!tableStart) continue;
      inFrom = word === "FROM" || word === "JOIN" || comma;
      const target = nodes[i + 1];
      if (!target) continue;
      const path = pathOf(state, target);
      const name = path[path.length - 1];
      const alias = nodes[i + (keyword(state, nodes[i + 2]) === "AS" ? 3 : 2)];
      const hasAlias = alias && /^(Identifier|QuotedIdentifier)$/.test(alias.name);
      if (pos >= target.from && pos <= (hasAlias ? alias.to : target.to)) declaration = true;
      const table = name && (postgres
        ? byName.get(normalized(name))
        : byName.get(name.text) ?? folded.get(normalized(name)));
      if (!table || (path.length === 1 && ctes.has(name.text.toLowerCase())) ||
          (path.length >= 2 && !matches(path[path.length - 2], table.parent)) ||
          (path.length === 3 && !matches(path[0], database)) || path.length > 3) {
        unknown = true;
        continue;
      }
      sources.push({ table, path, qualifier: hasAlias ? nameOf(state, alias) : name });
    }
    return { at, sources, clause, declaration, unknown };
  }

  function matching(sources: Source[], prefix: Name[]) {
    if (!prefix.length) return sources;
    return sources.filter(({ qualifier, path }) => {
      if (prefix.length === 1) return normalized(qualifier) === normalized(prefix[0]);
      return prefix.length === path.length && path.every((part, i) => normalized(part) === normalized(prefix[i]));
    });
  }

  function target(state: EditorState, pos: number, side: -1 | 1): SqlTarget | null {
    const { at, sources, declaration, unknown } = context(state, pos, side);
    if (!identifier.test(at.name)) return null;
    for (const { table, path } of sources) {
      const name = path[path.length - 1];
      if (at.from === name.from) return { from: at.from, to: at.to, table };
    }
    if (declaration) return null;
    const node = at.parent?.name === "CompositeIdentifier" ? at.parent : at;
    if (at.to !== node.to || node.nextSibling?.name === "Parens" || keyword(state, node.prevSibling) === "AS") return null;
    const path = pathOf(state, node);
    const name = path.pop();
    if (!name || (!path.length && unknown)) return null;
    const hits = matching(sources, path).flatMap(({ table }) => {
      const column = table.columns.find(c => matches(name, c));
      return column ? [{ from: at.from, to: at.to, table, column }] : [];
    });
    return hits.length === 1 ? hits[0] : null;
  }

  function columns(state: EditorState, pos: number, explicit: boolean) {
    const { at, sources, clause, declaration } = context(state, pos, -1);
    if (!sources.length || declaration || /Comment|String|QuotedIdentifier/.test(at.name)) return null;
    const word = identifier.test(at.name);
    const from = word ? at.from : pos;
    const prefix = at.parent?.name === "CompositeIdentifier" ? pathOf(state, at.parent).filter(p => p.to <= from) : [];
    if (!prefix.length) {
      if (!/^(SELECT|WHERE|GROUP|ORDER|HAVING|ON|SET|RETURNING)$/.test(clause)) return null;
      if (!explicit && !word && !/(?:,|\bSELECT|\bDISTINCT)\s*$/i.test(state.sliceDoc(Math.max(0, pos - 80), pos))) return null;
    }
    const refs = matching(sources, prefix);
    return refs.length ? { from, refs, qualified: prefix.length > 0 } : null;
  }

  return { target, columns };
}
