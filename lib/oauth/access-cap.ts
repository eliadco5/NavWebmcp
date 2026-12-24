// 3.11.2: agent clients whose access is capped by the groups of the ID-JAG
// they were issued for (an identity linked by email to another account).
// The cap is the "accessCaps" record of the agent client; only clients with
// this id prefix look it up, so no other request pays for the read.
export const ACCESS_CAP_PREFIX = "c_cap";
