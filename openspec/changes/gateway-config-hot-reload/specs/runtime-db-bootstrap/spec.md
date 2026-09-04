# runtime-db-bootstrap Specification

## MODIFIED Requirements

### Requirement: Runtime bootstrap SHALL be DB-authoritative
The gateway runtime configuration SHALL be loaded from database state and environment variables only. YAML configuration files SHALL NOT participate in runtime bootstrap decisions. After bootstrap, an admin write to the `gateway_config` singleton SHALL be reflected in the live runtime `AppConfig` for the reloadable subset of fields without a server restart: the `PATCH /admin/database` handler SHALL invoke `refreshGatewaySettings` to re-read the reloadable fields from the singleton and mutate the shared `AppConfig` in-place. Restart-required fields (those bound into a Fastify hook closure, constructor option, or plugin/store instance at setup) SHALL be persisted and take effect on the next restart; the handler SHALL emit a `log.warn` and a `restart_required` response array for any restart-required field changed (see the `gateway-config-reload` capability for the field classification and reload mechanism).

#### Scenario: Startup without YAML succeeds
- **WHEN** `GATEWAY_CONFIG_PATH` is unset and database bootstrap prerequisites are met
- **THEN** the gateway SHALL start successfully using DB-derived runtime configuration

#### Scenario: Startup with YAML path still uses DB runtime state
- **WHEN** `GATEWAY_CONFIG_PATH` is set and the gateway starts
- **THEN** runtime configuration SHALL still be sourced from database state and environment variables only

#### Scenario: A post-bootstrap admin write to a reloadable field is live without a restart
- **WHEN** after bootstrap an admin `PATCH /admin/database` changes a reloadable field (e.g. `request_timeout_ms`) and the handler calls `refreshGatewaySettings`
- **THEN** the live runtime `AppConfig` SHALL reflect the new value immediately and the next request SHALL observe it, with no restart

#### Scenario: A post-bootstrap admin write to a restart-required field is persisted but not live
- **WHEN** after bootstrap an admin `PATCH /admin/database` changes a restart-required field (e.g. `rate_limit_rpm`)
- **THEN** the value SHALL be persisted to the singleton (taking effect on the next restart), the live hook SHALL continue to use the old value, and the handler SHALL signal the field via `log.warn` and the `restart_required` response array
