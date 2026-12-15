import { matters, minute, now, timeReads, worker } from "./large-todo-fixture.ts";
import { desktopTodosRead } from "../../../packages/daemon/src/lib/desktop/opt-in.ts";
import { neoTodoReads } from "../../../packages/daemon/src/storage/repositories/neo-matter-repository.ts";
import { neoTodoSessionReads } from "../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts";

const ref = worker(50);
const openIds = Array.from({ length: matters / 50 }, (_, i) => `ask-${i * 50}`);
const matterCalls: Record<string, unknown[]> = {
  getQuestion: ["question-50"],
  standaloneQuestions: [],
  getTodo: ["todo-50"],
  getCheckable: ["todo-50"],
  getMatter: ["ask-50"],
  openQuestionChecks: [],
  snapshot: [undefined, 60, true, undefined, [], { id: "neo", readAnswers: true }],
  planContext: [true],
  planTodoPlacement: [
    { sessionId: "neo", title: "Todo 50", askId: "ask-50" },
    now,
  ],
  doneTodoFacts: ["ask-50"],
  matterFacts: [{ matterId: "ask-50" }],
  listCheckable: [],
  listLiveBreakdowns: [],
  listAwaitingNeoDecision: [],
  listOpenMatters: [],
  listTodosForMatters: [openIds],
  listFamilyTodos: ["ask-50"],
  followedRefs: [],
  listStalledMatters: [now],
  listGoalMatters: ["none"],
  todoLinks: [openIds.map((id) => id.replace("ask", "todo"))],
};
const sessionCalls: Record<string, unknown[]> = {
  readCard: ["todo-50"],
  unrecordedStarts: [],
  startRecovery: ["todo-50"],
  awaitingReports: [],
  nudgeContext: ["todo-50"],
  nudgeFacts: ["todo-50"],
  stopContext: ["todo-50"],
  queueFacts: [],
  neoStepFacts: [{ includeFinishedAsks: true }],
  workerName: [ref],
  workerMatter: [ref],
  syncedActivity: [[ref]],
  syncedLive: [ref],
  wasNamedByHuman: [ref],
  doingTodoOn: [ref, null, ["todo", "doing", "blocked"]],
  finishedWorkers: [now - 7 * 24 * 60 * minute],
  otherReleases: ["todo-50"],
  reuseFacts: ["todo-50"],
  reusesMatterWorker: ["todo-5050"],
  cleanWorkerFacts: ["todo-50"],
  startedIdentity: [ref],
};
const desktop = {
  name: desktopTodosRead.name,
  methods: ["oneWorker", "allActive"],
  run: (db: never, { args }: { args: [{ worker?: string }] }) =>
    desktopTodosRead.run(db, args[0], undefined as never),
};
timeReads("todo-read-cost", [
  [desktop, { oneWorker: [{ worker: ref.id }], allActive: [{}] }],
  [neoTodoReads, matterCalls],
  [neoTodoSessionReads, sessionCalls],
]);
