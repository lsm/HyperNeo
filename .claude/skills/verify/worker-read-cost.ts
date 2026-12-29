import { now, timeReads, worker } from "./large-todo-fixture.ts";
import { workStartedSessionReads } from "../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts";
import { workCleanupReads } from "../../../packages/daemon/src/storage/repositories/work-cleanup-worker.ts";
import { readCatchUpWorkers } from "../../../packages/daemon/src/storage/repositories/work-delivery-input-repository.ts";
import { codingTurnPrReads } from "../../../packages/daemon/src/lib/neo/packs/coding/turn-prs.ts";

const ref = worker(51);
const folder = "/synthetic/worker-51";
const pulls = Array.from(
  { length: 20 },
  (_, i) => `https://github.com/synthetic/app/pull/${i * 7}`,
);
const catchUp = {
  name: readCatchUpWorkers.name,
  methods: ["finishedSince"],
  run: (db: never, { args }: { args: [number] }) =>
    readCatchUpWorkers.run(db, args[0], undefined as never),
};
timeReads("worker-read-cost", [
  [
    workStartedSessionReads,
    {
      startedWork: [],
      startedByUs: [ref],
      archiveInputSince: [ref],
      trustedWorker: [ref],
      linkedClaudeSession: ["none", now],
      attachedClaudeLinks: [now],
      openClaudeCard: [{ id: "none" }],
      slotWorkers: ["hyperneo"],
      startedIdentity: [ref],
      startedFolders: ["hyperneo"],
      reusableWorkers: ["hyperneo", "todo-5050", "neo"],
      todoRoles: ["todo-51"],
      workerCheckout: [ref],
      workerPreparations: ["hyperneo"],
      exclusiveWorkspace: ["worker-51"],
    },
  ],
  [
    workCleanupReads,
    {
      owners: [],
      liveBindings: [],
      evidence: ["todo-51"],
      referenced: [[folder]],
      markedDirectories: [],
      protection: [folder, ref],
      workerFolders: [],
      reclaimedProjects: [],
      gone: [],
    },
  ],
  [catchUp, { finishedSince: [now - 7 * 24 * 60 * 60_000] }],
  [codingTurnPrReads, { own: ["todo-51"], mentions: [pulls] }],
]);
