import { expect, test } from "bun:test";
import { openSqlite } from "../src/sqlite.ts";
import { xrayQuery } from "../src/xray.ts";

test("rows_read is only called exact when the result shows every index probe", async () => {
  const db = await openSqlite(":memory:");
  try {
    db.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);
      CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER, created INTEGER, note TEXT);
      CREATE INDEX ix ON orders (user_id, created);
      INSERT INTO users VALUES (1, 'a'), (2, 'b');
    `);
    for (let i = 0; i < 100; i++) {
      db.prepare("INSERT INTO orders (user_id, created, note) VALUES (?, ?, ?)").run(1 + (i % 2), i, "n");
    }
    const bound = (sql: string) => xrayQuery(db, sql).rows_read_is_lower_bound;

    expect(bound("SELECT id FROM orders WHERE user_id = 1")).toBe(false);
    expect(bound("SELECT id FROM orders WHERE user_id = 1 AND created > 50")).toBe(false);
    expect(bound("SELECT id FROM orders WHERE user_id = 1 LIMIT 5")).toBe(false);
    expect(bound("SELECT name FROM users WHERE id = 1")).toBe(false);

    expect(bound("SELECT COUNT(*) FROM orders WHERE user_id = 1")).toBe(true);
    expect(bound("SELECT DISTINCT user_id FROM orders WHERE user_id = 1")).toBe(true);
    expect(bound("SELECT id FROM orders WHERE user_id = 1 ORDER BY note LIMIT 5")).toBe(true);
    expect(bound("SELECT id FROM orders WHERE user_id = 1 LIMIT 5 OFFSET 20")).toBe(true);
    expect(bound("SELECT u.name, COUNT(*) FROM users u JOIN orders o ON o.user_id = u.id GROUP BY u.id")).toBe(true);
  } finally {
    db.close();
  }
});
