import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase, type LaunchForgeDatabase } from "./db.js";
import { SqliteUserRepository, UserRepositoryError, credentialsSchema } from "./users.js";

let db: LaunchForgeDatabase;
let users: SqliteUserRepository;

beforeEach(() => {
  db = openDatabase(":memory:");
  users = new SqliteUserRepository(db);
});

afterEach(() => {
  db.close();
});

describe("User accounts", () => {
  it("stores passwords as salted scrypt hashes, never in the clear", async () => {
    await users.createUser({ email: "Founder@Example.com", password: "launchforge-test-password" });

    const row = db.prepare("SELECT email, password_hash FROM users").get() as {
      email: string;
      password_hash: string;
    };

    expect(row.email).toBe("founder@example.com");
    expect(row.password_hash).toMatch(/^scrypt\$/);
    expect(row.password_hash).not.toContain("launchforge-test-password");
  });

  it("produces a different hash for the same password", async () => {
    await users.createUser({ email: "a@example.com", password: "launchforge-test-password" });
    await users.createUser({ email: "b@example.com", password: "launchforge-test-password" });

    const rows = db.prepare("SELECT password_hash FROM users").all() as { password_hash: string }[];

    expect(rows[0]?.password_hash).not.toBe(rows[1]?.password_hash);
  });

  it("verifies correct credentials and rejects wrong ones", async () => {
    const created = await users.createUser({ email: "founder@example.com", password: "launchforge-test-password" });

    await expect(
      users.verifyCredentials({ email: "founder@example.com", password: "launchforge-test-password" })
    ).resolves.toMatchObject({ id: created.id });
    await expect(
      users.verifyCredentials({ email: "founder@example.com", password: "wrong-password-entirely" })
    ).resolves.toBeUndefined();
    await expect(
      users.verifyCredentials({ email: "nobody@example.com", password: "launchforge-test-password" })
    ).resolves.toBeUndefined();
  });

  it("refuses duplicate accounts", async () => {
    await users.createUser({ email: "founder@example.com", password: "launchforge-test-password" });

    await expect(
      users.createUser({ email: "FOUNDER@example.com", password: "another-long-password" })
    ).rejects.toBeInstanceOf(UserRepositoryError);
  });

  it("expires sessions and refuses to resolve them afterwards", async () => {
    const user = await users.createUser({ email: "founder@example.com", password: "launchforge-test-password" });
    const { session } = await users.createSession(user.id, -1);

    await expect(users.findSession(session.id)).resolves.toBeUndefined();
    expect(db.prepare("SELECT COUNT(*) AS count FROM sessions").get()).toMatchObject({ count: 0 });
  });

  it("resolves a live session and clears it on sign-out", async () => {
    const user = await users.createUser({ email: "founder@example.com", password: "launchforge-test-password" });
    const { session } = await users.createSession(user.id);

    await expect(users.findSession(session.id)).resolves.toMatchObject({ user: { id: user.id } });

    await users.deleteSession(session.id);

    await expect(users.findSession(session.id)).resolves.toBeUndefined();
  });

  it("requires a password long enough to resist guessing", () => {
    expect(credentialsSchema.safeParse({ email: "a@example.com", password: "short" }).success).toBe(false);
    expect(
      credentialsSchema.safeParse({ email: "a@example.com", password: "launchforge-test-password" }).success
    ).toBe(true);
  });
});
