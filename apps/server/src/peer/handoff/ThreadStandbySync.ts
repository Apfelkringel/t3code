import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadStandbyStatus } from "@t3tools/contracts/rpc";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as PeerLinks from "../PeerLinks.ts";
import * as ThreadHandoff from "./ThreadHandoff.ts";

const ENDED = new Set(["completed", "failed", "cancelled", "interrupted", "rolled_back"]);
/** A turn that waits for the user changes nothing, so it is copied once. */
const WORKING = new Set(["preparing", "starting", "running"]);
/** What keeps a thread from being copied seldom goes away within a minute. */
const RETRY_AFTER = Duration.minutes(10);

/**
 * Keeps the chosen linked environment's copies of this one's threads current: when a turn ends,
 * and every minute while one runs, since a machine can go offline mid-turn.
 */
export class ThreadStandbySync extends Context.Service<
  ThreadStandbySync,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly status: Effect.Effect<ThreadStandbyStatus>;
    /** Copies every thread that changed since its last copy. */
    readonly sync: Effect.Effect<void>;
  }
>()("t3/peer/handoff/ThreadStandbySync") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const handoff = yield* ThreadHandoff.ThreadHandoff;
  const links = yield* PeerLinks.PeerLinks;
  // One pass at a time: packing reads the whole checkout, so passes must not pile up.
  const passes = yield* Semaphore.make(1);

  let target: EnvironmentId | null = null;
  let lastSavedAt: string | null = null;
  /** Why no thread can be copied now. */
  let blocked: string | null = null;
  /** Threads to copy; true while their turn still works, so they stay for the next pass. */
  const waiting = new Map<ThreadId, boolean>();
  const copied = new Map<ThreadId, string>();
  const failures = new Map<
    ThreadId,
    { readonly message: string; readonly retryAt: DateTime.Utc }
  >();

  const retarget = Effect.fnUntraced(function* (next: EnvironmentId | null) {
    if (next === target) return;
    target = next;
    lastSavedAt = null;
    blocked = null;
    waiting.clear();
    copied.clear();
    failures.clear();
    if (next === null) return;
    const { threads: shells } = yield* threads.getShellSnapshot({
      location: "active",
      unsettledOnly: true,
    });
    for (const shell of shells) waiting.set(shell.id, shell.activeRunId !== null);
  });

  const copy = Effect.fnUntraced(function* (threadId: ThreadId, to: EnvironmentId) {
    // The user may turn this off or pick another machine during a long pass.
    if ((yield* settings.getSettings).threadStandbyEnvironmentId !== to) return;
    const running = waiting.get(threadId) === true;
    // Taken off first: a turn that ends during the copy puts the thread back for the next pass.
    if (!running) waiting.delete(threadId);
    const saved = yield* Effect.result(handoff.copyTo(threadId, to, copied.get(threadId)));
    if (saved._tag === "Failure") {
      if (saved.failure.reason === "not_found") {
        waiting.delete(threadId);
        failures.delete(threadId);
        return;
      }
      failures.set(threadId, {
        message: saved.failure.message,
        retryAt: DateTime.addDuration(yield* DateTime.now, RETRY_AFTER),
      });
      if (!waiting.has(threadId)) waiting.set(threadId, false);
      return;
    }
    failures.delete(threadId);
    if (saved.success === null) {
      if (running) waiting.delete(threadId);
      return;
    }
    if (saved.success !== copied.get(threadId)) {
      copied.set(threadId, saved.success);
      lastSavedAt = DateTime.formatIso(yield* DateTime.now);
    }
  });

  const sync = passes
    .withPermits(1)(
      Effect.gen(function* () {
        yield* retarget((yield* settings.getSettings).threadStandbyEnvironmentId);
        const to = target;
        const now = yield* DateTime.now;
        const due = [...waiting.keys()].filter((threadId) => {
          const failed = failures.get(threadId);
          return failed === undefined || !DateTime.isLessThan(now, failed.retryAt);
        });
        if (to === null || due.length === 0) return;
        // One question for all threads, before any of them is packed.
        const peer = yield* Effect.result(links.resolve(to));
        blocked =
          peer._tag === "Failure"
            ? peer.failure.message
            : peer.success.capabilities.threadStandby === true
              ? null
              : "Update T3 Code on the other machine to keep copies there.";
        if (blocked !== null) return;
        yield* Effect.forEach(due, (threadId) => copy(threadId, to), {
          discard: true,
        });
      }),
    )
    .pipe(Effect.ignoreCause({ log: true }));

  const start: ThreadStandbySync["Service"]["start"] = () =>
    forkParked(
      Stream.mergeAll(
        [
          threads.streamReactorEvents("lifecycle").pipe(
            Stream.filter((event) => event.type === "run.updated"),
            Stream.tap((event) =>
              Effect.sync(() => {
                if (target === null) return;
                waiting.set(event.threadId, WORKING.has(event.payload.status));
                if (ENDED.has(event.payload.status)) failures.delete(event.threadId);
              }),
            ),
            Stream.filter((event) => target !== null && ENDED.has(event.payload.status)),
            Stream.map(() => undefined),
          ),
          settings.streamChanges.pipe(
            Stream.map((next) => next.threadStandbyEnvironmentId),
            Stream.changes,
            Stream.map(() => undefined),
          ),
          Stream.tick("1 minute").pipe(Stream.map(() => undefined)),
        ],
        { concurrency: "unbounded" },
      ).pipe(
        // Turns that end while a pass runs share the next one.
        Stream.buffer({ capacity: 1, strategy: "sliding" }),
        Stream.runForEach(() => sync),
        Effect.ignoreCause({ log: true }),
      ),
    );

  const status = Effect.sync((): ThreadStandbyStatus => ({
    environmentId: target,
    lastSavedAt,
    failed: blocked === null ? failures.size : waiting.size,
    lastError: blocked ?? [...failures.values()].at(-1)?.message ?? null,
  }));

  return ThreadStandbySync.of({ start, sync, status });
});

export const layer = Layer.effect(ThreadStandbySync, make);
