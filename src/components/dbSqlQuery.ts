import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { schemaCompletionSource, type SQLDialect, type SQLNamespace } from "@codemirror/lang-sql";
import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, hoverTooltip } from "@codemirror/view";
import type { TFunction } from "i18next";
import { db } from "../services/db";
import type { TableInfo, TableRef } from "../types/db";
import type { DbEngine } from "../types/domain";
import { completionSchema, quoteAlways, quoteIdent, type SchemaTable } from "../utils/dbDialect";
import { columnIndexes } from "../utils/dbGrid";
import { sqlCatalog, type SqlTarget } from "../utils/dbSqlContext";

export interface SqlQuery {
  paneId: string;
  engine: DbEngine;
  database: string;
  schema: string;
  tables: SchemaTable[];
  onOpenTable: (table: TableRef) => void;
  t: TFunction;
}

function describe(hit: SqlTarget, info: TableInfo | undefined, t: TFunction) {
  const { table, column } = hit;
  const dom = document.createElement("div");
  dom.className = "cm-db-description";
  const title = document.createElement("strong");
  title.textContent = [table.parent, table.name, column].filter(Boolean).join(".");
  dom.append(title);
  const body = document.createElement("pre");
  if (column) {
    const col = info?.columns.find(c => c.name === column);
    if (col && info) {
      const indexes = columnIndexes(column, info.indexes);
      const lines = [`${col.dbType} ${col.nullable ? "NULL" : "NOT NULL"}`];
      if (col.default) lines.push(`DEFAULT ${col.default}`);
      if (col.key && !indexes.some(x => x.role === "primary")) lines.push(t("db.grid.index_primary"));
      for (const ix of indexes) lines.push(`${t(`db.grid.index_${ix.role}`)}  ${ix.name} (${ix.columns.join(", ")})`);
      if (col.comment) lines.push(`${t("db.grid.cardComment")}  ${col.comment}`);
      body.textContent = lines.join("\n");
    }
  } else {
    // Some drivers only expose a DDL for views. Show actual column metadata in that case.
    body.textContent = info?.ddl || info?.columns.map(c => `${c.name}  ${c.dbType}`).join("\n") || table.columns.join("\n");
  }
  if (body.textContent) dom.append(body);
  return { dom };
}

const setLink = StateEffect.define<SqlTarget | null>();
const link = StateField.define<SqlTarget | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setLink)) return effect.value;
    return tr.docChanged || tr.reconfigured ? null : value;
  },
  provide: field => EditorView.decorations.from(field, hit => hit
    ? Decoration.set([Decoration.mark({ class: "cm-db-link" }).range(hit.from, hit.to)])
    : Decoration.none),
});

function tableLinks(catalog: ReturnType<typeof sqlCatalog>, open: (table: SchemaTable) => void) {
  return ViewPlugin.fromClass(class {
    pointer: MouseEvent | null = null;
    constructor(readonly view: EditorView) {
      window.addEventListener("keydown", this.modifier);
      window.addEventListener("keyup", this.modifier);
      window.addEventListener("blur", this.clear);
    }
    destroy() {
      window.removeEventListener("keydown", this.modifier);
      window.removeEventListener("keyup", this.modifier);
      window.removeEventListener("blur", this.clear);
    }
    modifier = (event: KeyboardEvent) => {
      if (this.pointer && (event.key === "Control" || event.key === "Meta")) this.show(event.ctrlKey || event.metaKey);
    };
    clear = () => {
      this.pointer = null;
      this.show(false);
    };
    find(event: MouseEvent) {
      const { view } = this;
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos == null) return null;
      const rect = view.coordsAtPos(pos);
      if (!rect) return null;
      const hit = catalog.target(view.state, pos, event.clientX < rect.left ? -1 : 1);
      return hit && !hit.column ? hit : null;
    }
    show(active: boolean) {
      const hit = active && this.pointer ? this.find(this.pointer) : null;
      if (this.view.state.field(link)?.from !== hit?.from) this.view.dispatch({ effects: setLink.of(hit) });
    }
  }, {
    eventHandlers: {
      mousemove(event) {
        this.pointer = event;
        this.show(event.ctrlKey || event.metaKey);
      },
      mouseleave() { this.clear(); },
      mousedown(event) {
        if (event.button !== 0 || !(event.ctrlKey || event.metaKey)) return false;
        const hit = this.find(event);
        if (!hit) return false;
        event.preventDefault();
        this.clear();
        open(hit.table);
        return true;
      },
    },
  });
}

export function sqlQuerySupport(dialect: SQLDialect, query: SqlQuery): Extension {
  const { engine, tables, database, schema, paneId, onOpenTable, t } = query;
  const catalog = sqlCatalog(tables, database, engine === "postgres");
  const fallback = schemaCompletionSource({
    dialect, schema: completionSchema(engine, tables, schema || database) as SQLNamespace,
  });
  const ref = ({ name, kind }: SchemaTable): TableRef => ({ database, schema, name, kind });
  // Share in-flight reads across completion and hover, scoped to this version of the catalog.
  const cache = new Map<SchemaTable, Promise<TableInfo | undefined>>();
  function metadata(table: SchemaTable) {
    let result = cache.get(table);
    if (!result) {
      result = db.tableInfo(paneId, ref(table)).catch(() => {
        cache.delete(table);
        return undefined;
      });
      cache.set(table, result);
    }
    return result;
  }

  async function complete(ctx: CompletionContext): Promise<CompletionResult | null> {
    const match = catalog.columns(ctx.state, ctx.pos, ctx.explicit);
    if (!match) return fallback(ctx);
    const { from, refs, qualified } = match;
    // Never issue a query per table in a JOIN or block name completion on a slow connection.
    const info = refs.length === 1 ? await Promise.race([
      metadata(refs[0].table), new Promise<undefined>(resolve => setTimeout(resolve, 200)),
    ]) : undefined;
    if (ctx.aborted) return null;
    const types = new Map(info?.columns.map(c => [c.name, c.dbType]));
    const options = refs.flatMap(({ table, qualifier }) => table.columns.map(label => {
      const name = engine === "postgres" && /[A-Z]/.test(label) ? quoteAlways(engine, label) : quoteIdent(engine, label);
      const apply = !qualified && refs.length > 1 ? `${qualifier.raw}.${name}` : name;
      return { label, apply, type: "property", detail: types.get(label) || qualifier.text, boost: 10 };
    }));
    return { from, options, validFor: /^[\p{L}\p{N}_$]*$/u };
  }

  return [
    dialect.language.data.of({ autocomplete: complete }),
    link,
    tableLinks(catalog, table => onOpenTable(ref(table))),
    hoverTooltip(async (view, pos, side) => {
      const hit = catalog.target(view.state, pos, side);
      if (!hit) return null;
      const info = await metadata(hit.table);
      return { pos: hit.from, end: hit.to, above: true, create: () => describe(hit, info, t) };
    }, { hideOnChange: true }),
  ];
}
