# 数据库客户端

可以从会话管理器新建数据库连接，也可以[导入 Navicat 或 dbx 的连接](/guide/migration)。如果只需要查数据，建议先把会话设为**只读**。通过 MCP 使用这个会话时，只读限制仍然生效。

## 连接数据库

| 类型 | 支持的数据库 |
| --- | --- |
| MySQL 及兼容数据库 | MySQL、MariaDB、TiDB、OceanBase、Doris、StarRocks |
| PostgreSQL 及兼容数据库 | PostgreSQL、Amazon Redshift、openGauss、Greenplum |
| 其他 SQL 数据库 | SQLite、SQL Server、ClickHouse |
| 文档和键值数据库 | MongoDB（含副本集）、Redis |

网络连接可启用 TLS，或通过 SSH 跳板机、代理和[远程节点](/guide/remote-node)访问。已有连接地址时，可以把 `postgres://user@host/db` 这样的地址填入快速连接栏。

## 浏览表和索引

在左侧选中数据库或模式（Schema），右侧会列出表、视图和集合。双击表名查看数据。选中对象还可以查看行数、大小、索引、存储引擎、创建时间、注释及建表语句，具体字段取决于数据库类型。

<DocImage src="/media/database.jpg" alt="左侧选择 PostgreSQL 对象，右侧浏览和编辑数据" width="1114" height="753" />

## 执行 SQL

默认按 `Ctrl+Enter` 只运行选中的内容。如果没有选中文本，就执行光标所在的语句。需要保留上一组结果时，可以固定结果标签，或按 `Alt+Enter` 打开新的结果标签。

| 快捷键 | 操作 |
| --- | --- |
| `Ctrl+Enter` | 执行选中内容或当前语句 |
| `Alt+Enter` | 执行并在新标签页显示结果 |
| `Ctrl+\` | 执行当前行 |
| `Ctrl+Shift+\` | 从开头执行到光标位置 |
| `F5` | 执行整个脚本 |
| `Ctrl+Shift+E` | 查看执行计划，适用于 MySQL、PostgreSQL、ClickHouse 和 SQLite |
| `Ctrl+Shift+U` / `Ctrl+Shift+L` | 转成大写或小写 |
| `Ctrl+O` / `Ctrl+S` | 打开或保存 SQL 文件 |

编辑器会补全库名、表名和列名，也可以格式化代码、添加注释或查找替换。事务与编辑器标签页绑定。执行 `DROP`、`TRUNCATE` 或没有 `WHERE` 的更新、删除语句前，会弹窗确认。

## 修改和导出数据

1. 使用分页、排序和筛选缩小结果范围。多个条件可以用括号分组，也可以从单元格快速筛选。
2. 双击单元格修改数据，也可以新增或删除行。核对后点 **保存**，本次改动在同一个事务里提交。
3. 可以导入 CSV，或导出 CSV、TSV、Excel、JSON 和 SQL `INSERT` 语句。

## MongoDB 和 Redis

**MongoDB** 可以展开嵌套文档，查看索引，或在 `mongosh` 风格的编辑器中查询。执行范围快捷键与 SQL 编辑器一致。编辑文档后需要保存，导入支持 JSON 和 CSV。

**Redis** 可以按模式和类型查找键，编辑 String、Hash、List、Set、ZSet 等类型的值，也可以直接使用 Redis 命令行。
