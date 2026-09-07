/**
 * Dialect-conditional schema re-export.
 *
 * Both `sqlite-tables.ts` and `pg-tables.ts` define the same set of tables
 * with identical TypeScript property names. ESM `export *` requires a static
 * module specifier, so we statically import both table sets and re-export the
 * one matching the currently selected dialect (`DB_DIALECT`, resolved once at
 * module load). Consumers import from here and get the table set for the
 * running dialect.
 *
 * The dialect does not change during a process lifetime, so a single
 * load-time selection is safe.
 */

import { getDialect } from "../dialect.js";
import * as sqliteTables from "./sqlite-tables.js";
import * as pgTables from "./pg-tables.js";

const dialect = getDialect();
const tables = dialect === "postgres" ? pgTables : sqliteTables;

// Re-export every table for the active dialect. Both modules export the same
// set of names, so the value exported for each name is the active dialect's
// table definition.
export const schemaMigrations = tables.schemaMigrations;
export const models = tables.models;
export const modelChains = tables.modelChains;
export const chainModels = tables.chainModels;
export const gatewayConfig = tables.gatewayConfig;
export const aiChatSessions = tables.aiChatSessions;
export const aiChatMessages = tables.aiChatMessages;
export const aiChatAuditEvents = tables.aiChatAuditEvents;
export const workspaces = tables.workspaces;
export const workspaceModelConfigs = tables.workspaceModelConfigs;
export const workspaceTokens = tables.workspaceTokens;
export const workspaceMembers = tables.workspaceMembers;
export const workspaceUsageRecords = tables.workspaceUsageRecords;
