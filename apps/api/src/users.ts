import { randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { z } from "zod";
import type { LaunchForgeDatabase } from "./db.js";

const scrypt = promisify(scryptCallback) as (
  password: string,
  salt: Buffer,
  keylen: number
) => Promise<Buffer>;

const KEY_LENGTH = 64;

export const credentialsSchema = z.object({
  email: z.string().email().max(320),
  password: z.string().min(12, "Password must be at least 12 characters.").max(200)
});

export const signUpSchema = credentialsSchema.extend({
  displayName: z.string().min(1).max(120).optional()
});

export interface User {
  id: string;
  email: string;
  displayName: string;
  createdAt: string;
}

export interface Session {
  id: string;
  userId: string;
  expiresAt: string;
}

export interface UserRepository {
  createUser(input: { email: string; password: string; displayName?: string | undefined }): Promise<User>;
  verifyCredentials(input: { email: string; password: string }): Promise<User | undefined>;
  findById(id: string): Promise<User | undefined>;
  createSession(userId: string, ttlHours?: number): Promise<{ session: Session; user: User }>;
  findSession(sessionId: string): Promise<{ session: Session; user: User } | undefined>;
  deleteSession(sessionId: string): Promise<void>;
  countUsers(): Promise<number>;
}

export class UserRepositoryError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string
  ) {
    super(message);
  }
}

/**
 * Users and sessions.
 *
 * Passwords are stored as scrypt hashes with a per-user random salt and compared in
 * constant time. Session ids are 256 bits of CSPRNG output and are the only credential
 * the browser ever holds; they live in an httpOnly cookie, so page scripts cannot read
 * them.
 */
export class SqliteUserRepository implements UserRepository {
  constructor(private readonly db: LaunchForgeDatabase) {}

  async createUser(input: { email: string; password: string; displayName?: string | undefined }): Promise<User> {
    const email = normalizeEmail(input.email);
    const existing = this.db.prepare("SELECT id FROM users WHERE email = ?").get(email);

    if (existing) {
      throw new UserRepositoryError(409, "An account already exists for this email.");
    }

    const user: User = {
      id: randomUUID(),
      email,
      displayName: input.displayName?.trim() || email.split("@")[0] || "Founder",
      createdAt: new Date().toISOString()
    };

    this.db
      .prepare(
        "INSERT INTO users (id, email, display_name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)"
      )
      .run(user.id, user.email, user.displayName, await hashPassword(input.password), user.createdAt);

    return user;
  }

  async verifyCredentials(input: { email: string; password: string }): Promise<User | undefined> {
    const row = this.db
      .prepare("SELECT id, email, display_name, password_hash, created_at FROM users WHERE email = ?")
      .get(normalizeEmail(input.email)) as
      | { id: string; email: string; display_name: string; password_hash: string; created_at: string }
      | undefined;

    if (!row) {
      // Spend comparable time on a miss so response timing does not reveal whether the
      // account exists.
      await hashPassword(input.password);
      return undefined;
    }

    if (!(await verifyPassword(input.password, row.password_hash))) {
      return undefined;
    }

    return toUser(row);
  }

  async findById(id: string): Promise<User | undefined> {
    const row = this.db
      .prepare("SELECT id, email, display_name, created_at FROM users WHERE id = ?")
      .get(id) as { id: string; email: string; display_name: string; created_at: string } | undefined;

    return row ? toUser(row) : undefined;
  }

  async createSession(userId: string, ttlHours = 24 * 7): Promise<{ session: Session; user: User }> {
    const user = await this.findById(userId);

    if (!user) {
      throw new UserRepositoryError(404, "User not found.");
    }

    const session: Session = {
      id: randomBytes(32).toString("base64url"),
      userId,
      expiresAt: new Date(Date.now() + ttlHours * 3_600_000).toISOString()
    };

    this.db
      .prepare("INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .run(session.id, session.userId, new Date().toISOString(), session.expiresAt);

    return { session, user };
  }

  async findSession(sessionId: string): Promise<{ session: Session; user: User } | undefined> {
    const row = this.db
      .prepare(
        `SELECT s.id, s.user_id, s.expires_at, u.email, u.display_name, u.created_at
         FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.id = ?`
      )
      .get(sessionId) as
      | {
          id: string;
          user_id: string;
          expires_at: string;
          email: string;
          display_name: string;
          created_at: string;
        }
      | undefined;

    if (!row) {
      return undefined;
    }

    if (Date.parse(row.expires_at) <= Date.now()) {
      await this.deleteSession(row.id);
      return undefined;
    }

    return {
      session: { id: row.id, userId: row.user_id, expiresAt: row.expires_at },
      user: {
        id: row.user_id,
        email: row.email,
        displayName: row.display_name,
        createdAt: row.created_at
      }
    };
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
  }

  async countUsers(): Promise<number> {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM users").get() as { count: number };
    return row.count;
  }
}

function toUser(row: { id: string; email: string; display_name: string; created_at: string }): User {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    createdAt: row.created_at
  };
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, KEY_LENGTH);
  return `scrypt$${salt.toString("base64")}$${derived.toString("base64")}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [algorithm, saltPart, hashPart] = stored.split("$");

  if (algorithm !== "scrypt" || !saltPart || !hashPart) {
    return false;
  }

  const expected = Buffer.from(hashPart, "base64");
  const derived = await scrypt(password, Buffer.from(saltPart, "base64"), expected.length);

  return derived.length === expected.length && timingSafeEqual(derived, expected);
}
