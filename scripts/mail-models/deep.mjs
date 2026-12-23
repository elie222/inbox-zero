import assert from "node:assert/strict";
import { draftMessageIdsForDelivery } from "../../apps/web/utils/mail-engine/compose-policy.ts";

// Compare every opening position with an independent bounded queue, including
// the case where sync already removed the opening copy from the session.
let checks = 0;
for (let opening = -1; opening <= 500; opening++) {
  const opened = opening < 0 ? undefined : String(opening);
  const ids = [];
  const expected = [];
  for (let save = 0; save <= 500; save++) {
    const id = String(save);
    ids.push(id);
    expected.push(id);
    if (expected.length > 50) expected.splice(expected[0] === opened ? 1 : 0, 1);
    if (save < opening) continue;
    assert.deepEqual(draftMessageIdsForDelivery(ids, opened), expected);
    if (opened) {
      const synced = ids.filter((copy) => copy !== opened);
      assert.deepEqual(draftMessageIdsForDelivery(synced, opened), [
        opened,
        ...synced.slice(-49),
      ]);
    }
    checks++;
  }
}
console.log(`Checked ${checks} delivery histories`);
