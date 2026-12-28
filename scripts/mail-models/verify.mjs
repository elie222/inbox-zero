import { execFile } from "node:child_process";
import { readdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { promisify } from "node:util";
import { project } from "./projection.ts";

const root = resolve(import.meta.dirname, "../..");
const cli = join(root, "apps/web/node_modules/tla/dist/cli.js");
const composePolicy = "../../apps/web/utils/mail-engine/compose-policy.ts";
const previewPolicy = "../../apps/web/utils/mail-engine/preview-policy.ts";
const tabSessionPolicy =
  "../../apps/web/utils/mail-engine/tab-session-policy.ts";
const mailUiPolicy = "../../apps/web/utils/mail-engine/mail-ui-policy.ts";
const accountOrderPolicy = "../../apps/desktop/src/account-order-policy.ts";
const cases = [];
for (const inbox of [false, true]) {
  for (const archived of [false, true]) {
    for (const restored of [false, true]) {
      for (const foreign of [false, true]) {
        cases.push({
          inbox,
          archived,
          restored,
          foreign,
          ...project(inbox, archived, restored, foreign),
        });
      }
    }
  }
}
const vectors = join(import.meta.dirname, "projection.json");
const json = `${JSON.stringify({ cases }, null, 2)}\n`;
if (process.argv.includes("--write-vectors")) await writeFile(vectors, json);
if ((await readFile(vectors, "utf8")) !== json)
  throw new Error(
    "Projection changed. Review and regenerate the shared vectors with --write-vectors.",
  );

const models = {
  accountRead: 24,
  accountOrder: 148,
  accountPreview: 145,
  scheduledCompletion: 4,
  outbox: 6,
  delivery: 1484,
  recovery: 40,
  readback: 8,
  editRetry: 18,
  visibility: 6,
  saveConflict: 15,
  deferred: 8,
  sentClear: 31,
  clearAck: 104,
  resume: 15,
  backup: 8,
  backupOwnership: 9,
  compose: 4,
  copies: 13,
  undo: 9,
  handoff: 28,
  sync: 18,
  projection: 16,
  preview: 11,
  read: 4,
  downloads: 32,
  tabHandover: 12,
  workerSession: 9,
  optimisticArchive: 7,
  readerAdvance: 17,
  listSelectionFocus: 8,
};
const files = (await readdir(import.meta.dirname)).filter((file) =>
  file.endsWith(".tla.ts"),
);
for (const file of files) {
  if (!Object.hasOwn(models, file.slice(0, -7)))
    throw new Error(`Register ${file} with a minimum reachable state count`);
}
const temp = await mkdtemp(join(tmpdir(), "mail-models-"));
try {
  // Exercise the same checker with a broken production decision. A parse error,
  // timeout or missing import must never count as detecting the regression.
  const mutations = {
    accountOrderRetry: [
      "!retrying || !queued",
      "true",
      "confirmLatestSave",
      accountOrderPolicy,
      "accountOrder",
    ],
    accountOrderFallback: [
      "retryLocally: !input.order",
      "retryLocally: false",
      "confirmLatestSave",
      accountOrderPolicy,
      "accountOrder",
    ],
    accountPreview: [
      "current.firstRead !== undefined && event.readId >= current.firstRead",
      "true",
      "protectAccountPreview",
      "../../apps/web/utils/account-order-preview.ts",
    ],
    accountRead: [
      "inflight === request",
      "inflight !== null",
      "preserveCurrentRead",
      "../../apps/web/utils/account-read-policy.ts",
    ],
    scheduledCompletion: [
      'where: { status: "APPLYING" }',
      'where: { status: "ERROR" }',
      "preserveFailure",
      "../../apps/web/utils/scheduled-actions/completion.ts",
    ],
    sync: [
      "restored || saved?.requestId !== requestId",
      "restored || !saved",
      "hideOnlySendingCopies",
    ],
    read: ["displaced === false", "true", "refusedStaysUnread", previewPolicy],
    preview: [
      "!input.previewOpen",
      "true",
      "restoreOnceWhenFree",
      previewPolicy,
    ],
    downloads: [
      "newestAvailableCopy(copies, available)",
      "copies.at(-1)",
      "noSupersededSave",
    ],
    outbox: [
      "claimedBy != null",
      "true",
      "settleOnce",
      "../../packages/mail-sqlite/src/operation-policy.ts",
    ],
    delivery: [
      "return [openedId, ...recent.slice(-49)]",
      "return recent",
      "preserveOpenedCopy",
    ],
    resume: ["owner ? owner === writer : sameRevision", "sameRevision", "resumeOnlyOwnReply"],
    deferred: [
      'status === "succeeded"',
      'status !== "verifying"',
      "clearOnlyDelivered",
    ],
    deferredAlwaysWait: [
      'if (status === "succeeded") return "clear";',
      'if (status === "succeeded") return "wait";',
      "clearOnlyDelivered",
      composePolicy,
      "deferred",
    ],
    backupOwnershipReject: [
      'resolution === "saved" && keptUpdatedAt < updatedAt',
      "keptUpdatedAt < updatedAt",
      "preserveOwnerBackup",
      composePolicy,
      "backupOwnership",
    ],
    backupOwnershipSelect: [
      "if (acceptedWriterId !== null)",
      "if (false)",
      "preserveOwnerBackup",
      composePolicy,
      "backupOwnership",
    ],
    sentClear: ['if (status === "conflict") return "reload"', 'if (status === "conflict") return "done"', "hideOnlySentRevision"],
    clearAck: ["empty && stored === expected + 1", "empty", "onlyConfirmNextClear"],
    saveConflict: ['missing ? "create" : "compare"', '"compare"', "boundedRetry"],
    visibility: ["sameEntry && empty", "empty", "onlyReleaseOriginalSlot"],
    editRetry: [
      "editTime === storedTime && sameWriter",
      "editTime === storedTime",
      "preserveConcurrentEdit",
    ],
    readback: [
      "sameWrite && storedRevision === (expectedRevision ?? 0) + 1",
      "storedRevision === (expectedRevision ?? 0) + 1",
      "onlyDiscardOwnWrite",
    ],
    recovery: [
      'claimed ? "yield" : "restore"',
      '"restore"',
      "preserveOwnership",
    ],
    backup: ["!recovery || sameEdit", "true", "preserveNewest"],
    compose: ["current === null", 'current !== "send"', "exclusive"],
    copies: ["copies.findLast", "copies.find", "oneEditor"],
    tabHandoverSnapshot: [
      "if (ownerFenced) return messageOwnerId === connectedOwnerId;",
      "if (ownerFenced) return true;",
      "fencedOwnerTraffic",
      tabSessionPolicy,
      "tabHandover",
    ],
    tabHandoverOwner: [
      "targetOwnerId === undefined || targetOwnerId === activeOwnerId",
      "true",
      "fencedOwnerTraffic",
      tabSessionPolicy,
      "tabHandover",
    ],
    workerSessionFence: [
      "activeAccount !== undefined && activeAccount !== nextAccountId",
      "false",
      "fencedWorkerSession",
      tabSessionPolicy,
      "workerSession",
    ],
    workerSessionSnapshot: [
      'stateKind === "running" && handleActive',
      'stateKind === "running"',
      "fencedWorkerSession",
      tabSessionPolicy,
      "workerSession",
    ],
    optimisticArchiveFlash: [
      'return event.stillInSource ? "awaiting_snapshot" : "visible";',
      'return "visible";',
      "noFlashBackAndUndoVisible",
      mailUiPolicy,
      "optimisticArchive",
    ],
    optimisticArchiveNewMail: [
      'if (phase === "hiding" && !event.inSource) return "hiding_dropped";',
      'if (false) return "hiding_dropped";',
      "noFlashBackAndUndoVisible",
      mailUiPolicy,
      "optimisticArchive",
    ],
    readerAdvanceHijack: [
      "if (input.advancedThreadSettled) return false;",
      "if (false) return false;",
      "neverHijackSettledReader",
      mailUiPolicy,
      "readerAdvance",
    ],
    listSelectionFocusDrift: [
      "if (retainedIndex >= 0) {",
      "if (false && retainedIndex >= 0) {",
      "focusAndAnchorStable",
      mailUiPolicy,
      "listSelectionFocus",
    ],
  };
  for (const [
    name,
    [original, replacement, , path = composePolicy, modelName = name],
  ] of Object.entries(mutations)) {
    const policy = await readFile(join(import.meta.dirname, path), "utf8");
    const model = await readFile(
      join(import.meta.dirname, `${modelName}.tla.ts`),
      "utf8",
    );
    if (!policy.includes(original))
      throw new Error(`Update the ${name} mutation`);
    await writeFile(
      join(temp, `${name}-policy.ts`),
      policy.replace(original, replacement),
    );
    await writeFile(
      join(temp, `${name}.ts`),
      model.replace(path, `./${name}-policy.ts`),
    );
  }
  const jobs = [
    ...Object.keys(models).map((name) => ({
      name,
      file: join(import.meta.dirname, `${name}.tla.ts`),
    })),
    ...Object.entries(mutations).map(([name, [, , invariant]]) => ({
      name,
      file: join(temp, `${name}.ts`),
      invariant,
    })),
  ];
  await Promise.allSettled([worker(), worker()]).then((results) => {
    for (const result of results)
      if (result.status === "rejected") throw result.reason;
  });
  async function worker() {
    while (jobs.length) {
      const { name, file, invariant } = jobs.shift();
      const start = performance.now();
      const { stdout, stderr, code } = await promisify(execFile)(
        process.execPath,
        [cli, file],
        { cwd: temp, timeout: 90_000, killSignal: "SIGKILL" },
      ).catch((error) => {
        if (error.killed || error.signal || typeof error.code !== "number")
          throw error;
        return error;
      });
      const output = `${stdout}\n${stderr}`;
      const states = Number(
        output.match(
          /(\d+) distinct states found, 0 states left on queue/,
        )?.[1],
      );
      if (invariant) {
        if (
          !output.includes(`Error: Invariant ${invariant} is violated.`) ||
          !output.includes("State 3:")
        )
          throw new Error(output);
      } else if (
        code !== undefined ||
        !output.includes(
          "Model checking completed. No error has been found.",
        ) ||
        !(states >= models[name])
      )
        throw new Error(output);
      console.log(
        name,
        invariant ? `caught violation of ${invariant}` : `${states} states`,
        `${Math.round(performance.now() - start)}ms`,
      );
    }
  }
} finally {
  await rm(temp, { recursive: true, force: true });
}
