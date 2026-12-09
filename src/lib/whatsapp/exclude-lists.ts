import { sql } from "drizzle-orm";

import { db } from "@/lib/db/client";
import { normalizePhone } from "@/lib/identity/normalize-phone";

/**
 * The numbers of everybody on any of these database lists.
 *
 * Used to leave people OUT of a broadcast: "send to database 2, but skip
 * anyone who is also on database 1". Matched by number, not by contact row,
 * because the same person can be a lead or a student as well, and it is the
 * person who must not be messaged.
 *
 * Read on the direct connection rather than the composer's own client on
 * purpose: this only ever removes people from a send, and a composer who can
 * not see the excluded list must still have its members kept out.
 */
export async function phonesOnLists(listIds: string[]): Promise<Set<string>> {
  if (listIds.length === 0) return new Set();
  const list = sql.join(
    listIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const rows = await db.execute<{ phone: string }>(sql`
    select distinct c.phone
    from contact_list_members m
    join contacts c on c.id = m.contact_id
    where m.list_id in (${list})
      and c.deleted_at is null
      and c.phone is not null
  `);
  return new Set([...rows].map((r) => normalizePhone(r.phone) ?? r.phone));
}
