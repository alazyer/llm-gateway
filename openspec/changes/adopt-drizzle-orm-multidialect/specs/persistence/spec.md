## MODIFIED Requirements

### Requirement: REQ-PERSIST-001: SQL persistence backend selected by dialect
The gateway SHALL persist gateway state in a SQL database accessed via the Drizzle ORM. The dialect SHALL be selected by the `DB_DIALECT` environment variable as `sqlite` (default) or `postgres`. SQLite SHALL be accessed via a synchronous-capable driver wrapped by Drizzle; PostgreSQL SHALL be accessed via `drizzle-orm/node-postgres`. No direct use of a database driver outside the Drizzle layer SHALL remain in repository or storage code.

**Rationale**: The gateway is single-process and SQLite remains the zero-config default for that case, but operators needing an external managed database for high-availability or concurrency SHALL be able to opt into PostgreSQL without code changes.

#### Scenario: Requirement behavior is enforced
- **WHEN** the gateway evaluates this requirement
- **THEN** the gateway SHALL enforce the behavior described by this requirement

### Requirement: REQ-PERSIST-002: Dialect-conditional database location
For the `sqlite` dialect, the database file path SHALL be configurable via the `GATEWAY_DB_PATH` environment variable, defaulting to `./data/gateway.db`, and the gateway SHALL create parent directories if they do not exist. For the `postgres` dialect, the gateway SHALL connect using the `DATABASE_URL` environment variable connection string and SHALL NOT use `GATEWAY_DB_PATH`.

**Rationale**: A file path applies to a file-based database; a connection string applies to a network database. Each dialect uses the location input appropriate to its connection model.

#### Scenario: Requirement behavior is enforced
- **WHEN** the gateway evaluates this requirement
- **THEN** the gateway SHALL enforce the behavior described by this requirement

### Requirement: REQ-PERSIST-006: Model table schema
The gateway SHALL persist models in a `models` table. Column names, constraints, defaults, and nullability SHALL be preserved. Column types SHALL be expressed via the ORM's type system: booleans (`supports_tools`, `supports_streaming`) SHALL use boolean-typed columns (native boolean on PostgreSQL; integer-with-boolean-mode on SQLite), and the `capabilities_json` column SHALL be a JSON-typed column (jsonb on PostgreSQL; text-with-json-mode on SQLite). The on-disk representation on SQLite SHALL remain integer-for-boolean and text-for-JSON so existing databases are unchanged.

| Column | Type (logical) | Constraints | Description |
|--------|------|-------------|-------------|
| name | TEXT | PRIMARY KEY | Unique model identifier |
| upstream_model | TEXT | NOT NULL | Name sent to upstream provider |
| base_url | TEXT | NOT NULL | Upstream API base URL |
| api_key_env | TEXT | NOT NULL | Environment variable name for API key |
| owned_by | TEXT | NOT NULL DEFAULT 'llm-gateway' | Model owner |
| created | INTEGER | NOT NULL | Unix timestamp |
| supports_tools | BOOLEAN | NOT NULL DEFAULT true | Boolean: supports tool calls |
| supports_streaming | BOOLEAN | NOT NULL DEFAULT true | Boolean: supports streaming |
| unknown_field_mode | TEXT | NOT NULL DEFAULT 'warn' | 'warn' or 'enforce' |
| unknown_field_window_requests | INTEGER | NOT NULL DEFAULT 100 | Sliding window size |
| source | TEXT | | 'static' or 'copilot-proxy' |
| source_prefix | TEXT | | Copilot proxy prefix (e.g., 'copilot-') |
| connection_id | TEXT | | Copilot proxy connection ID (nullable) |
| status | TEXT | NOT NULL DEFAULT 'active' | 'active' or 'inactive' |
| status_reason | TEXT | | Human-readable reason for last status change |
| status_changed_at | INTEGER | | Unix timestamp of last status change |
| capabilities_json | JSON | | JSON blob of Copilot proxy model capabilities |
| max_input_tokens | INTEGER | | Maximum input context window in tokens, or NULL when unknown |
| upstream_surface | TEXT | NOT NULL DEFAULT 'chat-completions' | Upstream wire protocol |
| updated_at | INTEGER | NOT NULL | Unix timestamp of last row update |

#### Scenario: Requirement behavior is enforced
- **WHEN** the gateway evaluates this requirement
- **THEN** the gateway SHALL enforce the behavior described by this requirement

### Requirement: REQ-PERSIST-010: Repository data access via ORM
The gateway SHALL provide a repository layer that abstracts database reads and writes through the Drizzle ORM. Repository functions SHALL be `async`, returning `Promise`s, and SHALL NOT construct dialect-specific SQL strings directly. The `AppConfig` runtime object SHALL be populated from database state. API key values SHALL continue to be resolved from environment variables at runtime (only the `api_key_env` column is stored in the database, never the resolved key value). Missing runtime secret values SHALL surface as inference-path failures for affected targets, not as startup failure.

**Rationale**: Preserves startup permissiveness while keeping secrets out of persistent storage, and makes the data layer dialect-portable.

#### Scenario: Requirement behavior is enforced
- **WHEN** the gateway evaluates this requirement
- **THEN** the gateway SHALL enforce the behavior described by this requirement
