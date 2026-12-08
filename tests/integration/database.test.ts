import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import bcrypt from "bcrypt";
import type { Request, Response } from "express";

// Explicit opt-in only; NEVER fall back to the app's DATABASE_URL. Each run
// owns a random schema and applies the real migrations there. Nothing in the
// application's public schema is written, truncated, seeded or dropped.
const connectionString = process.env.ENJOYER_TEST_DATABASE_URL;
test(
  "PostgreSQL integration in an isolated schema",
  { skip: !connectionString, timeout: 120_000 },
  async (t) => {
    assert.ok(
      !new URL(connectionString!).hostname.includes("-pooler."),
      "Use a direct PostgreSQL connection for ENJOYER_TEST_DATABASE_URL; session search_path must stay isolated",
    );
    const schemaName = `enjoyer_test_${randomBytes(12).toString("hex")}`;
    assert.match(schemaName, /^enjoyer_test_[a-f0-9]{24}$/);
    const admin = new Pool({
      connectionString,
      max: 1,
      connectionTimeoutMillis: 5000,
    });
    const pool = new Pool({
      connectionString,
      max: 6,
      connectionTimeoutMillis: 5000,
      options: `-c search_path=${schemaName} -c statement_timeout=15000`,
    });
    let created = false;
    t.after(async () => {
      await pool.end();
      try {
        // Only the schema created successfully by this run can be removed.
        if (created) await admin.query(`drop schema "${schemaName}" cascade`);
      } finally {
        await admin.end();
      }
    });
    await admin.query(`create schema "${schemaName}"`);
    created = true;
    const client = await pool.connect();
    try {
      await client.query("begin");
      const journal = JSON.parse(
        await readFile(
          new URL("../../drizzle/meta/_journal.json", import.meta.url),
          "utf8",
        ),
      ) as { entries: { tag: string }[] };
      for (const entry of journal.entries) {
        assert.match(entry.tag, /^\d{4}_[a-z0-9_]+$/);
        const migration = await readFile(
          new URL(`../../drizzle/${entry.tag}.sql`, import.meta.url),
          "utf8",
        );
        // Generated migrations explicitly qualify enum/FK references as public.
        // Point those references into the isolated schema as well.
        await client.query(
          migration.replaceAll('"public".', `"${schemaName}".`),
        );
      }
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }

    const db = drizzle(pool);
    mock.module("../../src/db/index.ts", { namedExports: { db, pool } });
    mock.module("../../src/configs/env.ts", {
      namedExports: {
        env: {
          NODE_ENV: "test",
          ACCESS_TOKEN_SECRET: "isolated-test-secret-never-for-real-tokens",
          COOKIE_SAMESITE: "lax",
          CLIENT_URL: "https://order.example.test",
        },
      },
    });
    mock.module("../../src/lib/logger.ts", {
      namedExports: {
        securityLog() {},
        logger: { error() {}, info() {}, warn() {} },
        serializeError: () => ({}),
      },
    });
    mock.module("../../src/lib/pwned.ts", {
      namedExports: {
        isPwnedPassword: async () => false,
        pwnedPasswordResponse: () => ({}),
      },
    });
    mock.module("../../src/services/email.ts", {
      namedExports: {
        queueEmail() {},
        sendPasswordChangedEmail: async () => {},
        sendPasswordResetEmail: async () => {},
        sendInviteEmail: async () => {},
      },
    });
    const {
      users,
      sessions,
      categories,
      menuItems,
      menuOptionGroups,
      menuItemOptionGroups,
      shopTables,
    } = await import("../../src/db/schema.ts");
    const { createSession, rotateSession, revokeSessionFamily } =
      await import("../../src/lib/sessions.ts");
    const { newToken, sha256 } = await import("../../src/lib/tokens.ts");
    const { handleDeactivateAccount } =
      await import("../../src/controllers/accounts/deactivateAccount.ts");
    const { resetPassword } =
      await import("../../src/controllers/auth/password.ts");
    const { assignOptionGroups } =
      await import("../../src/controllers/menuItems/options.ts");
    const { createTable, updateTable } =
      await import("../../src/controllers/tables/admin.ts");
    const { resolveTable } =
      await import("../../src/controllers/tables/public.ts");
    const passwordHash = await bcrypt.hash("Integration test password 123!", 4);
    let identity = 0;
    async function user(role: "owner" | "manager" | "staff" = "staff") {
      const [row] = await db
        .insert(users)
        .values({
          name: "Integration test",
          email: `test-${++identity}@example.test`,
          role,
          password: passwordHash,
        })
        .returning();
      return row;
    }
    function response() {
      const result = { status: 200, body: undefined as any };
      const res = {
        status(code: number) {
          result.status = code;
          return this;
        },
        json(body: unknown) {
          result.body = body;
          return this;
        },
        clearCookie() {
          return this;
        },
      } as unknown as Response;
      return { result, res };
    }
    const fingerprint = { ip: "192.0.2.1", userAgent: "IntegrationBrowser" };

    await t.test("checkout readiness requires the migrated schema", async () => {
      const { isCheckoutDatabaseReady } = await import("../../src/lib/readiness.ts");
      assert.equal(await isCheckoutDatabaseReady(), true);
      await pool.query("alter table checkout_attempts rename column receipt to pending_receipt");
      try {
        assert.equal(await isCheckoutDatabaseReady(), false);
      } finally {
        await pool.query("alter table checkout_attempts rename column pending_receipt to receipt");
      }
      await pool.query("alter table checkout_attempts rename to pending_checkout_attempts");
      try {
        assert.equal(await isCheckoutDatabaseReady(), false);
      } finally {
        await pool.query("alter table pending_checkout_attempts rename to checkout_attempts");
      }
    });

    await t.test(
      "HTTP checkout prices drafts, fences uncertain attempts and shares limits across phones",
      async (checkoutTest) => {
        const { checkoutAttempts, holidayOverrides, menuOptions, orders, settings } =
          await import("../../src/db/schema.ts");
        const { getStoreStatus } = await import("../../src/lib/storeHours.ts");
        const { default: app } = await import("../../src/app.ts");
        const { closeTable, confirmOrder, listStaffOrders } = await import("../../src/controllers/orders/staff.ts");
        const server = app.listen(0, "127.0.0.1");
        checkoutTest.after(async () => {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        });
        if (!server.listening)
          await new Promise<void>((resolve) => server.once("listening", resolve));
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        const origin = `http://127.0.0.1:${address.port}`;
        const ready = await fetch(`${origin}/health/ready`, { signal: AbortSignal.timeout(8_000) });
        assert.equal(ready.status, 200);
        assert.deepEqual(await ready.json(), { ok: true });

        const [table, anotherTable] = await db.insert(shopTables).values([
          { name: "Independent checkout", qrToken: newToken(), orderLimit: 2 },
          { name: "Another independent visit", qrToken: newToken() },
        ]).returning();
        const [category] = await db.insert(categories).values({ name: "Draft menu" }).returning();
        const [item] = await db.insert(menuItems).values({
          categoryId: category.id, name: "Draft latte", price: "100.00",
        }).returning();
        const [group] = await db.insert(menuOptionGroups).values({
          name: "Milk", required: true, minSelections: 1, maxSelections: 1,
        }).returning();
        const [option] = await db.insert(menuOptions).values({
          groupId: group.id, name: "Oat", priceDelta: "30.00",
        }).returning();
        await db.insert(menuItemOptionGroups).values({ menuItemId: item.id, optionGroupId: group.id });

        async function http(path: string, body?: object, token = table.qrToken) {
          const res = await fetch(`${origin}/tables/${path}`, {
            method: body ? "POST" : "GET",
            headers: { "Content-Type": "application/json", "X-Table-Token": token },
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(8_000),
          });
          return { status: res.status, body: await res.json() };
        }
        const opened = await http("open", { token: table.qrToken });
        assert.equal(opened.status, 200);
        const visit = opened.body.data;
        assert.ok(!("cart" in visit));
        const sessionId: string = visit.session.id;
        const resumed = await http("resume", { token: table.qrToken, sessionId });
        assert.equal(resumed.status, 200);
        assert.ok(!("cart" in resumed.body.data));
        const revisions = await http(`realtime/changes?sessionId=${sessionId}`);
        assert.equal(revisions.status, 200);
        assert.deepEqual(Object.keys(revisions.body.data.resources).sort(), ["menu", "orders", "store", "tables"]);

        const draft = { sessionId, items: [{ menuItemId: item.id, quantity: 2, optionIds: [option.id], note: "less ice" }] };
        const review = await http("checkout/review", draft);
        assert.equal(review.status, 200);
        assert.equal(review.body.data.totals.total, "260.00");
        assert.deepEqual(await db.select().from(checkoutAttempts), []);
        const submission = {
          ...draft, customerName: "Alex", reviewToken: review.body.data.reviewToken,
          requestId: randomUUID(),
        };
        assert.equal((await http("checkout", submission, anotherTable.qrToken)).body.code, "TABLE_SESSION_REQUIRED");
        await db.update(menuOptions).set({ priceDelta: "35.00" }).where(eq(menuOptions.id, option.id));
        assert.equal((await http("checkout", submission)).body.code, "CHECKOUT_REVIEW_REQUIRED");
        const repriced = await http("checkout/review", draft);
        assert.equal(repriced.body.data.totals.total, "270.00");
        submission.reviewToken = repriced.body.data.reviewToken;
        const changed = { ...submission, items: [{ ...draft.items[0], note: "extra ice" }] };
        assert.equal((await http("checkout", changed)).body.code, "CHECKOUT_REVIEW_REQUIRED");
        await db.update(menuOptions).set({ isAvailable: false }).where(eq(menuOptions.id, option.id));
        assert.equal((await http("checkout", submission)).body.code, "OPTION_UNAVAILABLE");
        await db.update(menuOptions).set({ isAvailable: true }).where(eq(menuOptions.id, option.id));
        const { localDate } = await getStoreStatus();
        await db.insert(holidayOverrides).values({ date: localDate, closed: true });
        try {
          assert.equal((await http("checkout", submission)).body.code, "STORE_CLOSED");
        } finally {
          await db.delete(holidayOverrides).where(eq(holidayOverrides.date, localDate));
        }
        await db.insert(settings).values({
          key: "ordering_network",
          value: JSON.stringify({ enabled: true, address: "127.0.0.2", terminalHash: null, updatedAt: null }),
        });
        try {
          assert.equal((await http("checkout", submission)).body.code, "ORDERING_NETWORK_REQUIRED");
        } finally {
          await db.delete(settings).where(eq(settings.key, "ordering_network"));
        }

        const sealed = { ...submission, requestId: randomUUID() };
        const resolution = { sessionId, requestId: sealed.requestId };
        assert.equal((await http("checkout/resolve", resolution)).body.code, "ORDER_ATTEMPT_CLOSED");
        assert.equal((await http("checkout", sealed)).body.code, "ORDER_ATTEMPT_CLOSED");

        const competing = { ...submission, requestId: randomUUID() };
        const races = await Promise.all([http("checkout", submission), http("checkout", competing)]);
        assert.deepEqual(races.map(({ status }) => status).sort(), [201, 409]);
        assert.equal(races.find(({ status }) => status === 409)?.body.code, "ORDER_AWAITING_CONFIRMATION");
        const receipt = races.find(({ status }) => status === 201)!.body.data;
        const committed = races[0].status === 201 ? submission : competing;
        const [order] = await db.select().from(orders).where(eq(orders.id, receipt.order.id));
        assert.equal(order.customerName, "Alex");
        assert.ok(!("customerName" in receipt.order));
        assert.equal(receipt.order.status, "pending_confirmation");
        const board = response();
        board.res.locals = { query: { tableId: table.id, activeSessionOnly: true, limit: 20, offset: 0 } };
        await listStaffOrders({} as Request, board.res);
        assert.equal(board.result.body.data.length, 1);
        const [handoff] = board.result.body.data;
        assert.equal(handoff.id, order.id);
        assert.equal(handoff.customerName, "Alex");
        assert.equal(handoff.items[0].note, "less ice");
        assert.equal(handoff.items[0].lineTotal, "270.00");

        const manager = await user("manager");
        const confirmation = response();
        const staff = { id: manager.id, role: manager.role };
        await confirmOrder({ params: { id: order.id }, user: staff } as unknown as Request, confirmation.res);
        assert.equal(confirmation.result.status, 200);
        const replay = await http("checkout", committed);
        assert.equal(replay.status, 200);
        assert.deepEqual(replay.body.data, receipt);
        assert.deepEqual((await http("checkout/resolve", { sessionId, requestId: committed.requestId })).body.data, receipt);
        assert.equal((await http("checkout", { ...committed, customerName: "Another name" })).body.code, "CHECKOUT_REQUEST_CONFLICT");
        assert.equal((await http(`orders?sessionId=${sessionId}`)).body.data.orders[0].status, "received");

        const lastSlot = await Promise.all([
          http("checkout", { ...submission, requestId: randomUUID() }),
          http("checkout", { ...submission, requestId: randomUUID() }),
        ]);
        assert.deepEqual(lastSlot.map(({ status }) => status).sort(), [201, 409]);
        assert.equal(lastSlot.find(({ status }) => status === 409)?.body.code, "ORDER_LIMIT_REACHED");
        const tracking = await http(`orders?sessionId=${sessionId}`);
        assert.equal(tracking.body.data.orders.length, 2);
        assert.equal(tracking.body.data.summary.ordersRemaining, 0);

        const cancelled = await http(`orders/${order.id}/cancel?sessionId=${sessionId}`, {});
        assert.equal(cancelled.body.data.status, "cancelled");
        const close = response();
        await closeTable({
          params: { tableId: String(table.id) }, user: staff, body: { overrideUnpaid: true },
        } as unknown as Request, close.res);
        assert.equal(close.result.status, 200);
        const replacement = await http("open", { token: table.qrToken });
        assert.notEqual(replacement.body.data.session.id, sessionId);
        assert.equal((await http("checkout", committed)).body.code, "TABLE_SESSION_REQUIRED");
        const nextDraft = { ...draft, sessionId: replacement.body.data.session.id };
        const nextReview = await http("checkout/review", nextDraft);
        const nextSubmission = {
          ...committed, ...nextDraft, requestId: randomUUID(), reviewToken: nextReview.body.data.reviewToken,
        };
        const [placed, resolved] = await Promise.all([
          http("checkout", nextSubmission),
          http("checkout/resolve", { sessionId: nextDraft.sessionId, requestId: nextSubmission.requestId }),
        ]);
        if (placed.status === 201) {
          assert.equal(resolved.status, 200);
          assert.deepEqual(resolved.body.data, placed.body.data);
        } else {
          assert.equal(placed.body.code, "ORDER_ATTEMPT_CLOSED");
          assert.equal(resolved.body.code, "ORDER_ATTEMPT_CLOSED");
          const afterSeal = await http(`orders?sessionId=${nextDraft.sessionId}`);
          assert.equal(afterSeal.body.data.orders.length, 0);
        }

        const otherVisit = await http("open", { token: anotherTable.qrToken });
        assert.equal(otherVisit.status, 200);
        const otherDraft = {
          sessionId: otherVisit.body.data.session.id,
          items: Array.from({ length: 50 }, (_, index) => ({
            ...draft.items[0],
            quantity: 1,
            note: `${index + 1}: `.padEnd(500, "界"),
          })),
        };
        const otherReview = await http("checkout/review", otherDraft, anotherTable.qrToken);
        assert.equal(otherReview.status, 200);
        assert.equal(otherReview.body.data.items.length, 50);
        assert.equal(otherReview.body.data.totals.total, "6750.00");
        const retry = {
          ...committed, ...otherDraft, reviewToken: otherReview.body.data.reviewToken,
        };
        const retryResults = await Promise.all([
          http("checkout", retry, anotherTable.qrToken),
          http("checkout", retry, anotherTable.qrToken),
        ]);
        assert.deepEqual(retryResults.map(({ status }) => status).sort(), [200, 201]);
        assert.deepEqual(retryResults[0].body.data, retryResults[1].body.data);
        assert.notEqual(retryResults[0].body.data.order.id, order.id);
        assert.equal(retryResults[0].body.data.order.items.length, 50);
        assert.ok(retryResults[0].body.data.order.items.some(
          (line: { note: string }) => line.note === otherDraft.items[49].note,
        ));
      },
    );

    await t.test(
      "realtime sees committed changes across connections and isolates table sessions",
      async () => {
        const { readRevisions } =
          await import("../../src/lib/realtime/revisions.ts");
        const { tableSessions, orders } =
          await import("../../src/db/schema.ts");
        const [tableA, tableB] = await db
          .insert(shopTables)
          .values([
            { name: "Realtime A", qrToken: newToken() },
            { name: "Realtime B", qrToken: newToken() },
          ])
          .returning();
        const [sessionA] = await db
          .insert(tableSessions)
          .values({ tableId: tableA.id })
          .returning();
        const [sessionB] = await db
          .insert(tableSessions)
          .values({ tableId: tableB.id })
          .returning();
        const scopeA = {
          kind: "table" as const,
          tableId: tableA.id,
          sessionId: sessionA.id,
        };
        const scopeB = {
          kind: "table" as const,
          tableId: tableB.id,
          sessionId: sessionB.id,
        };
        const beforeA = await readRevisions(scopeA);
        const beforeB = await readRevisions(scopeB);
        const beforeStaff = await readRevisions({ kind: "staff" });
        const writer = await pool.connect();
        const orderId = randomUUID();
        const insertOrder = () => writer.query(
          "insert into orders (id, order_number, table_id, table_session_id, status, subtotal, total) values ($1, $2, $3, $4, 'pending_confirmation', 100, 100)",
          [orderId, "20261112-001", tableA.id, sessionA.id],
        );
        try {
          await writer.query("begin");
          await insertOrder();
          assert.equal((await readRevisions(scopeA)).resources.orders, beforeA.resources.orders);
          await writer.query("rollback");
          assert.equal((await readRevisions(scopeA)).resources.orders, beforeA.resources.orders);
          await writer.query("begin");
          await insertOrder();
          await writer.query("commit");
        } finally {
          await writer.query("rollback");
          writer.release();
        }
        const placed = await readRevisions(scopeA);
        assert.notEqual(placed.resources.orders, beforeA.resources.orders);
        assert.equal(
          (await readRevisions(scopeB)).resources.orders,
          beforeB.resources.orders,
        );
        assert.notEqual(
          (await readRevisions({ kind: "staff" })).resources.orders,
          beforeStaff.resources.orders,
        );
        await db
          .update(orders)
          .set({ status: "rejected", rejectionReason: "expired" })
          .where(eq(orders.id, orderId));
        assert.notEqual(
          (await readRevisions(scopeA)).resources.orders,
          placed.resources.orders,
        );
        await db
          .update(tableSessions)
          .set({ status: "closed", closedAt: new Date(), closedBy: "timeout" })
          .where(eq(tableSessions.id, sessionA.id));
        assert.notEqual(
          (await readRevisions(scopeA)).resources.tables,
          beforeA.resources.tables,
        );
      },
    );

    await t.test(
      "simultaneous refreshes after a network change keep both successors usable",
      async () => {
        const account = await user();
        const start = await createSession(
          account.id,
          passwordHash,
          fingerprint,
        );
        assert.ok(start);
        const moved = { ...fingerprint, ip: "192.0.2.2" };
        const results = await Promise.all([
          rotateSession(start.token, moved),
          rotateSession(start.token, moved),
        ]);
        assert.ok(results.every((r) => r.ok));
        const rows = await db
          .select()
          .from(sessions)
          .where(eq(sessions.userId, account.id));
        assert.equal(rows.length, 3);
        assert.ok(rows.every((row) => row.revokedAt === null));
        const consumed = rows.find(
          (row) => row.tokenHash === sha256(start.token),
        )!;
        assert.equal(consumed.ip, moved.ip);
        assert.ok(consumed.usedAt);
        const replay = await rotateSession(start.token, fingerprint);
        assert.ok(
          !replay.ok && replay.reason === "reuse" && replay.cause === "grace",
        );
        assert.ok(
          (
            await db
              .select()
              .from(sessions)
              .where(eq(sessions.userId, account.id))
          ).every((row) => row.revokedAt),
        );
      },
    );

    await t.test(
      "simultaneous Owners cannot deactivate each other and leave no Owner",
      async () => {
        const first = await user("owner"),
          second = await user("owner");
        const a = response(),
          b = response();
        await Promise.all([
          handleDeactivateAccount(
            {
              params: { id: String(second.id) },
              user: { id: first.id, role: "owner" },
            } as unknown as Request,
            a.res,
          ),
          handleDeactivateAccount(
            {
              params: { id: String(first.id) },
              user: { id: second.id, role: "owner" },
            } as unknown as Request,
            b.res,
          ),
        ]);
        assert.deepEqual([a.result.status, b.result.status].sort(), [200, 403]);
        const owners = await db
          .select()
          .from(users)
          .where(eq(users.role, "owner"));
        assert.equal(owners.filter((row) => row.active).length, 1);
      },
    );

    await t.test(
      "a reset token is consumed only once under simultaneous submissions",
      async () => {
        const account = await user();
        const token = newToken();
        await db
          .update(users)
          .set({
            resetPasswordTokenHash: sha256(token),
            resetPasswordExpiresAt: new Date(Date.now() + 60_000),
          })
          .where(eq(users.id, account.id));
        await createSession(account.id, passwordHash, fingerprint);
        const a = response(),
          b = response();
        const req = {
          body: { token, newPwd: "Changed integration password 456!" },
        } as Request;
        await Promise.all([
          resetPassword(req, a.res),
          resetPassword(req, b.res),
        ]);
        assert.deepEqual([a.result.status, b.result.status].sort(), [200, 400]);
        const [changed] = await db
          .select()
          .from(users)
          .where(eq(users.id, account.id));
        assert.equal(changed.resetPasswordTokenHash, null);
        assert.ok(await bcrypt.compare(req.body.newPwd, changed.password!));
        assert.ok(
          (
            await db
              .select()
              .from(sessions)
              .where(eq(sessions.userId, account.id))
          ).every((row) => row.revokedAt),
        );
      },
    );

    await t.test(
      "refresh racing logout cannot leave a valid successor",
      async () => {
        const account = await user();
        const start = await createSession(
          account.id,
          passwordHash,
          fingerprint,
        );
        assert.ok(start);
        await Promise.all([
          rotateSession(start.token, fingerprint),
          revokeSessionFamily(start.token),
        ]);
        const rows = await db
          .select()
          .from(sessions)
          .where(eq(sessions.userId, account.id));
        assert.ok(rows.length > 0 && rows.every((row) => row.revokedAt));
      },
    );

    await t.test(
      "concurrent option replacements produce one complete assignment",
      async () => {
        const [category] = await db
          .insert(categories)
          .values({ name: "Test category" })
          .returning();
        const [item] = await db
          .insert(menuItems)
          .values({ categoryId: category.id, name: "Test item", price: "1.00" })
          .returning();
        const groups = await db
          .insert(menuOptionGroups)
          .values([{ name: "A" }, { name: "B" }, { name: "C" }])
          .returning();
        const choices = [[groups[0].id, groups[1].id], [groups[2].id]];
        const a = response(),
          b = response();
        await Promise.all(
          choices.map((groupIds, i) =>
            assignOptionGroups(
              {
                params: { id: String(item.id) },
                body: { groupIds },
              } as unknown as Request,
              [a.res, b.res][i],
            ),
          ),
        );
        assert.deepEqual([a.result.status, b.result.status], [200, 200]);
        const links = await db
          .select()
          .from(menuItemOptionGroups)
          .where(eq(menuItemOptionGroups.menuItemId, item.id));
        const actual = links
          .map((link) => link.optionGroupId)
          .sort((a, b) => a - b);
        assert.ok(
          choices.some((ids) => JSON.stringify(ids) === JSON.stringify(actual)),
        );
        const invalid = response();
        await assignOptionGroups(
          {
            params: { id: String(item.id) },
            body: { groupIds: [2147483647] },
          } as unknown as Request,
          invalid.res,
        );
        assert.equal(invalid.result.status, 400);
        assert.deepEqual(
          (
            await db
              .select()
              .from(menuItemOptionGroups)
              .where(eq(menuItemOptionGroups.menuItemId, item.id))
          )
            .map((row) => row.optionGroupId)
            .sort((a, b) => a - b),
          actual,
        );
      },
    );

    await t.test(
      "table creation, rename, deactivation and reactivation retain the QR identity",
      async () => {
        const createdTable = response();
        await createTable(
          {
            body: { name: "Test table", orderLimit: 5, active: true },
          } as Request,
          createdTable.res,
        );
        assert.equal(createdTable.result.status, 201);
        const { id, qrToken } = createdTable.result.body.data;
        assert.match(qrToken, /^[A-Za-z0-9_-]{43}$/);
        const [stored] = await db
          .select()
          .from(shopTables)
          .where(eq(shopTables.id, id));
        assert.equal(stored.orderLimit, 5);
        for (const active of [true, false, true]) {
          const edit = response();
          await updateTable(
            {
              params: { id: String(id) },
              body: { name: "Renamed", orderLimit: 7, active },
            } as unknown as Request,
            edit.res,
          );
          assert.equal(edit.result.body.data.qrToken, qrToken);
          const scan = response();
          await resolveTable({ body: { token: qrToken } } as Request, scan.res);
          assert.equal(scan.result.status, active ? 200 : 404);
          if (active)
            assert.deepEqual(scan.result.body.data, {
              id,
              name: "Renamed",
              orderLimit: 7,
            });
        }
        // Test a real DB constraint, not just the HTTP validator.
        await assert.rejects(async () => {
          await db.insert(shopTables).values({
            name: "Invalid limit",
            qrToken: newToken(),
            orderLimit: 0,
          });
        });
      },
    );
  },
);
