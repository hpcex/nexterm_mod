# Databases

Create a database connection in the session manager or [import one from Navicat or dbx](/en/guide/migration). For inspection, set the session to **read-only**. This restriction also applies to queries through MCP.

## Connect to a database

| Family | Supported databases |
| --- | --- |
| MySQL | MySQL, MariaDB, TiDB, OceanBase, Doris, StarRocks |
| PostgreSQL | PostgreSQL, Amazon Redshift, openGauss, Greenplum |
| Other SQL engines | SQLite, SQL Server, ClickHouse |
| Document and key-value stores | MongoDB (including replica sets), Redis |

Network connections support TLS, SSH jump hosts, proxies and [remote nodes](/en/guide/remote-node). You can paste an address such as `postgres://user@host/db` into Quick Connect.

## Browse tables and indexes

Select a database or schema in the tree to list its tables, views and collections. Double-click a table to open its data. Depending on the engine, the object panel shows row count, size, indexes, storage engine, creation time, comments and DDL.

<DocImage src="/media/database.jpg" alt="PostgreSQL object tree and editable data grid" width="1114" height="753" />

## Run SQL

Use `Ctrl+Enter` to run the selection or, if nothing is selected, the statement at the cursor. Pin a result tab to keep it, or use `Alt+Enter` to open a new result tab.

| Shortcut | Action |
| --- | --- |
| `Ctrl+Enter` | Run the selection or current statement |
| `Alt+Enter` | Show results in a new tab |
| `Ctrl+\` | Run the current line |
| `Ctrl+Shift+\` | Run from the beginning to the cursor |
| `F5` | Run the entire script |
| `Ctrl+Shift+E` | Explain a query in MySQL, PostgreSQL, ClickHouse or SQLite |
| `Ctrl+Shift+U` / `Ctrl+Shift+L` | Convert text to upper or lower case |
| `Ctrl+O` / `Ctrl+S` | Open or save an SQL file |

The editor completes database, table and column names. It also supports formatting, comments, find and replace. Each editor tab has its own transaction. Nexterm asks for confirmation before `DROP`, `TRUNCATE` or an update or delete without `WHERE`.

## Edit or export rows

Filter and sort the grid to find rows. Group conditions with parentheses or filter by a cell value. Double-click a cell to edit it, or add or delete rows. **Save** commits pending changes together in one transaction.

Import CSV or export CSV, TSV, Excel, JSON and SQL `INSERT` statements.

## MongoDB and Redis

For MongoDB, expand embedded documents, inspect indexes and use the `mongosh`-style editor with the same execution shortcuts as SQL. Save to commit document edits. Import JSON or CSV.

For Redis, scan keys by pattern and type. Edit strings, hashes, lists, sets and sorted sets in the viewer or use the Redis command line.
