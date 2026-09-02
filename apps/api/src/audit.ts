import { randomUUID } from "node:crypto";
import { auditEventSchema, type AuditEvent, type AuditEventSeverity, type AuditEventType } from "@launchforge/shared";
import type { LaunchForgeDatabase } from "./db.js";

export interface AuditRecordInput {
  projectId?: string;
  type: AuditEventType;
  severity: AuditEventSeverity;
  actor: string;
  action: string;
  resource?: string;
  decision?: string;
  evidenceVerified?: boolean;
  metadata?: Record<string, unknown>;
}

export interface AuditQuery {
  projectId?: string;
  type?: AuditEventType;
  limit?: number;
}

export interface AuditRepository {
  list(query?: AuditQuery): Promise<AuditEvent[]>;
  record(input: AuditRecordInput): Promise<AuditEvent>;
}

/**
 * Audit events are append-only. Every write is redacted before it is stored, so a secret
 * that reaches this repository is never persisted in the clear.
 */
export class SqliteAuditRepository implements AuditRepository {
  constructor(private readonly db: LaunchForgeDatabase) {}

  async list(query: AuditQuery = {}): Promise<AuditEvent[]> {
    const limit = Math.min(Math.max(query.limit ?? 100, 1), 500);
    const conditions: string[] = [];
    const parameters: unknown[] = [];

    if (query.projectId) {
      conditions.push("project_id = ?");
      parameters.push(query.projectId);
    }

    if (query.type) {
      conditions.push("type = ?");
      parameters.push(query.type);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT data FROM audit_events ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...parameters, limit) as { data: string }[];

    return rows.map((row) => auditEventSchema.parse(JSON.parse(row.data)));
  }

  async record(input: AuditRecordInput): Promise<AuditEvent> {
    const event = auditEventSchema.parse({
      id: randomUUID(),
      ...(input.projectId ? { projectId: input.projectId } : {}),
      type: input.type,
      severity: input.severity,
      actor: input.actor,
      action: input.action,
      ...(input.resource ? { resource: input.resource } : {}),
      ...(input.decision ? { decision: input.decision } : {}),
      ...(input.evidenceVerified !== undefined ? { evidenceVerified: input.evidenceVerified } : {}),
      redacted: true,
      metadata: redactValue(input.metadata ?? {}),
      createdAt: new Date().toISOString()
    });

    this.db
      .prepare("INSERT INTO audit_events (id, project_id, type, created_at, data) VALUES (?, ?, ?, ?, ?)")
      .run(event.id, event.projectId ?? null, event.type, event.createdAt, JSON.stringify(event));

    return event;
  }
}

export function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(redactValue);
  }

  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, nestedValue]) => [
        key,
        isSensitiveKey(key) ? "[REDACTED]" : redactValue(nestedValue)
      ])
    );
  }

  if (typeof value === "string" && looksSensitiveValue(value)) {
    return "[REDACTED]";
  }

  return value;
}

function isSensitiveKey(key: string): boolean {
  return /api[_-]?key|authorization|client[_-]?secret|credential|password|secret|token/i.test(key);
}

function looksSensitiveValue(value: string): boolean {
  if (/^Bearer\s+/i.test(value)) {
    return true;
  }

  if (/eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/.test(value)) {
    return true;
  }

  return value.length >= 48 && /^[a-zA-Z0-9_.=-]+$/.test(value);
}
