import { pool } from "../db/index.ts";

export async function isCheckoutDatabaseReady(): Promise<boolean> {
  // Resolve the same table the checkout queries use. Check its columns and the
  // runtime role's privileges without reading receipts or attempting a write.
  const { rows } = await pool.query<{ ready: boolean }>(`
    with checkout as (select to_regclass('checkout_attempts') as relation)
    select coalesce(
      has_table_privilege(relation, 'SELECT')
      and has_table_privilege(relation, 'INSERT')
      and (
        select count(*)
        from pg_catalog.pg_attribute
        where attrelid = relation and not attisdropped
          and attname in ('table_session_id', 'request_id', 'submission_hash', 'receipt')
      ) = 4,
      false
    ) as ready
    from checkout
  `);
  return rows[0]?.ready === true;
}
