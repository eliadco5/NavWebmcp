// 3.11.2: agent clients whose access is capped by the groups of the ID-JAG
// they were issued for (an identity linked by email to another account).
// The cap is the "accessCaps" record of the agent client; only clients with
// this id prefix look it up, so no other request pays for the read.
export const ACCESS_CAP_PREFIX = "c_cap";

import type { User } from "@/lib/auth";
import { getRecordStrict } from "@/lib/management/records";
import { capToGroups } from "@/lib/access/resolve";

/** 3.13.2 (scan 2026-12-25): `user` held to the groups of the ID-JAG that
 *  `clientId` was issued for, wherever the person behind an agent client is
 *  worked out again (bearer authentication, event re-checks, webhook delivery,
 *  deferred runs). Null when the client has no cap record, or its groups give
 *  no access. PR 8 review: throws StoreUnavailable when the cap can't be read
 *  right now, so callers retry instead of treating it as revoked. */
export async function capForClient(clientId: string, user: User): Promise<User | null> {
  if (!clientId.startsWith(ACCESS_CAP_PREFIX)) return user;
  // Scan 2026-12-27 (S3, PR 9 #2): a cap lets the client through, so one
  // from memory counts only within 30 s of the last read; then unavailable.
  const cap = await getRecordStrict<{ groups: string[]; at?: string }>("accessCaps", clientId, {
    graceMs: 30_000,
    refuses: () => false,
    newer: (a, b) => ((b.at ?? "") > (a.at ?? "") ? b : a),
  });
  return cap ? capToGroups(user, cap.groups) : null;
}
