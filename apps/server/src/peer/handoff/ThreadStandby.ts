import {
  AuthSessionId,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { linkOriginIsFenced, OrchestrationV2LinkOrigin } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpThreadStandbyInput,
} from "@t3tools/contracts/orchestratorMcp";
import { ThreadHandoffError } from "@t3tools/contracts/peerLink";
import type { ThreadStandbyCopy } from "@t3tools/contracts/rpc";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as AuthSessions from "../../persistence/AuthSessions.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as HandoffImport from "./HandoffImport.ts";

const COPY_FILE = "copy.json";
/** A copy nobody renewed for this long belongs to a thread or machine that is gone. */
const MAX_AGE = Duration.days(90);

const StoredCopy = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    savedAt: Schema.String,
    linkOrigin: OrchestrationV2LinkOrigin,
    /** The thread's files beside this one, under a name made here. */
    files: Schema.String,
    input: OrchestratorMcpThreadStandbyInput,
  }),
);
type StoredCopy = typeof StoredCopy.Type;
const decodeCopy = Schema.decodeUnknownEffect(StoredCopy);
const encodeCopy = Schema.encodeEffect(StoredCopy);

interface Source {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

/**
 * The newest copy of each thread a linked environment keeps here, for when that environment goes
 * offline. A copy is inert until a user here continues it, which starts an independent thread:
 * the original may still be running behind a network outage, so neither side is closed.
 */
export class ThreadStandby extends Context.Service<
  ThreadStandby,
  {
    /** Replaces the thread's copy. The previous one stays whole until the new one is on disk. */
    readonly save: (
      input: OrchestratorMcpThreadStandbyInput,
      caller: { readonly uploadOwner: string; readonly linkOrigin: OrchestrationV2LinkOrigin },
    ) => Effect.Effect<void, OrchestratorMcpFailure>;
    readonly find: (source: Source) => Effect.Effect<ThreadStandbyCopy | null, ThreadHandoffError>;
    /** Starts a thread here from the copy. The same copy always gives the same thread. */
    readonly continueHere: (
      source: Source,
    ) => Effect.Effect<
      { readonly threadId: ThreadId; readonly projectId: ProjectId },
      ThreadHandoffError
    >;
  }
>()("t3/peer/handoff/ThreadStandby") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const handoffs = yield* HandoffImport.HandoffImport;
  const imports = yield* ThreadImportService.ThreadImportService;
  const projects = yield* ProjectService.ProjectService;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const sessions = yield* AuthSessions.AuthSessionRepository;
  const copies = yield* KeyedLock.make<string>();
  const root = path.join(config.stateDir, "thread-standby");

  // The names come from the other environment, so they never reach a path as they are.
  const directoryOf = (source: Source) =>
    crypto
      .digest(
        Digest.sha256,
        new TextEncoder().encode(`${source.environmentId}\n${source.threadId}`),
      )
      .pipe(
        Effect.map((digest) => path.join(root, Hex.encode(digest))),
        Effect.orDie,
      );

  const read = (directory: string) =>
    fileSystem.readFileString(path.join(directory, COPY_FILE)).pipe(
      Effect.flatMap(decodeCopy),
      Effect.catchIf(
        (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );

  /** Whether the link that sent a copy can still renew it; pairing again gives a new session. */
  const linkIsLive = Effect.fnUntraced(function* ({ sessionId }: OrchestrationV2LinkOrigin) {
    const session = yield* sessions.getById({ sessionId: AuthSessionId.make(sessionId) });
    const now = yield* DateTime.now;
    return Option.exists(
      session,
      ({ revokedAt, expiresAt }) => revokedAt === null && DateTime.isGreaterThan(expiresAt, now),
    );
  });

  /** Drops copies past `MAX_AGE`, so machines that are gone do not fill the disk. */
  const prune = Effect.gen(function* () {
    const oldest = DateTime.subtractDuration(yield* DateTime.now, MAX_AGE);
    for (const name of yield* fileSystem.readDirectory(root)) {
      const directory = path.join(root, name);
      const isOld = fileSystem.stat(path.join(directory, COPY_FILE)).pipe(
        // A first copy cut short leaves a folder without one.
        Effect.catch(() => fileSystem.stat(directory)),
        Effect.map(({ mtime }) =>
          Option.exists(mtime, (time) => time.getTime() < oldest.epochMilliseconds),
        ),
        Effect.orElseSucceed(() => false),
      );
      // Asked before locking too: a copy being continued holds its lock for minutes.
      if (!(yield* isOld)) continue;
      yield* copies.withLock(
        directory,
        Effect.gen(function* () {
          if (yield* isOld) yield* fileSystem.remove(directory, { recursive: true });
        }).pipe(Effect.ignore),
      );
    }
  }).pipe(Effect.ignore({ log: true }));

  const save: ThreadStandby["Service"]["save"] = Effect.fn("ThreadStandby.save")(function* (
    input,
    { uploadOwner, linkOrigin },
  ) {
    const failed = () =>
      new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "The copy of this thread could not be stored.",
      });
    const directory = yield* directoryOf(input.source);
    yield* copies.withLock(
      directory,
      Effect.gen(function* () {
        // A damaged copy is replaced like a missing one.
        const previous = yield* read(directory).pipe(Effect.orElseSucceed(() => undefined));
        if (
          previous !== undefined &&
          linkOriginIsFenced(linkOrigin) &&
          previous.linkOrigin.sessionId !== linkOrigin.sessionId &&
          (yield* linkIsLive(previous.linkOrigin).pipe(Effect.mapError(failed)))
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Another link keeps the copy of this thread.",
          });
        }
        const attachmentId = input.bundle?.attachmentId ?? input.scratch;
        if (
          attachmentId === undefined ||
          (input.bundle === undefined) === (input.scratch === undefined) ||
          (input.bundle === undefined) !== (input.projectId === undefined)
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "A copy needs a project with its Git bundle, or a No project folder.",
          });
        }
        yield* fileSystem
          .makeDirectory(directory, { recursive: true, mode: 0o700 })
          .pipe(Effect.mapError(failed));
        const files = `${yield* random.uuidV4()}.files`;
        yield* handoffs.keepUpload(attachmentId, uploadOwner, path.join(directory, files));
        yield* encodeCopy({
          version: 1,
          savedAt: DateTime.formatIso(yield* DateTime.now),
          linkOrigin,
          files,
          input,
        }).pipe(
          Effect.flatMap((contents) =>
            writeFileStringAtomically({ filePath: path.join(directory, COPY_FILE), contents }),
          ),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.mapError(failed),
        );
        // Also what a save cut short left behind.
        yield* fileSystem.readDirectory(directory).pipe(
          Effect.flatMap((names) =>
            Effect.forEach(
              names.filter((name) => name !== COPY_FILE && name !== files),
              (name) => fileSystem.remove(path.join(directory, name), { recursive: true }),
              { discard: true },
            ),
          ),
          Effect.ignore({ log: true }),
        );
      }),
    );
    yield* prune;
  });

  const load = (directory: string) =>
    read(directory).pipe(
      Effect.mapError(
        (cause) =>
          new ThreadHandoffError({
            reason: "failed",
            message: "The saved copy of this thread could not be read.",
            cause,
          }),
      ),
    );

  const find: ThreadStandby["Service"]["find"] = Effect.fn("ThreadStandby.find")(
    function* (source) {
      const copy = yield* directoryOf(source).pipe(Effect.flatMap(load));
      return copy === undefined ? null : { savedAt: copy.savedAt, title: copy.input.title };
    },
  );

  /** A user who deleted the thread this copy gave wants another one, and ids are never reused. */
  const unusedHandoffId = Effect.fnUntraced(function* (from: StoredCopy["input"]["source"]) {
    let handoffId = from.handoffId;
    for (let next = 2; ; next++) {
      const id = yield* ThreadImportService.importedThreadId(crypto, { ...from, handoffId });
      const taken = yield* threads.getThreadRecords(id, []).pipe(Effect.option);
      if (Option.isNone(taken) || taken.value.thread.deletedAt === null) return handoffId;
      handoffId = `${next}-${from.handoffId}`;
    }
  });

  const notContinued = (cause: { readonly message: string }) =>
    new ThreadHandoffError({ reason: "failed", message: cause.message, cause });

  const continueHere: ThreadStandby["Service"]["continueHere"] = Effect.fn(
    "ThreadStandby.continueHere",
  )(function* (source) {
    const directory = yield* directoryOf(source);
    return yield* copies.withLock(
      directory,
      Effect.gen(function* () {
        const copy = yield* load(directory);
        if (copy === undefined) {
          return yield* new ThreadHandoffError({
            reason: "not_found",
            message: "This machine has no copy of the thread.",
          });
        }
        const { bundle, scratch: _spent, projectId: kept, ...input } = copy.input;
        const file = path.join(directory, copy.files);
        // Its deleted thread's checkout may still be there, so the new one gets its own folder.
        const handoffId = yield* unusedHandoffId(input.source);
        const there = yield* bundle === undefined || kept === undefined
          ? handoffs
              .scratchFrom(input.title, file)
              .pipe(
                Effect.provideService(ManagedProjectFolders.ManagedProjectFolders, folders),
                Effect.mapError(notContinued),
              )
          : projects.getById(kept).pipe(
              Effect.mapError(notContinued),
              Effect.flatMap(
                Option.match({
                  onNone: () =>
                    Effect.fail(
                      new ThreadHandoffError({
                        reason: "refused",
                        message: "The project this thread belongs to is no longer on this machine.",
                      }),
                    ),
                  onSome: (project) =>
                    Effect.succeed({
                      projectId: kept,
                      workspace: () =>
                        handoffs.applyFile({
                          projectId: kept,
                          repoRoot: project.workspaceRoot,
                          handoffId: input.source.handoffId,
                          fenced: linkOriginIsFenced(copy.linkOrigin),
                          bundle,
                          subagentBranches: input.subagentBranches,
                          bundlePath: file,
                          folderId: handoffId,
                        }),
                    }),
                }),
              ),
            );
        const { threadId, projectId } = yield* imports
          .importThread({
            ...input,
            ...there,
            source: { ...input.source, handoffId },
            // What a limited link sent stays limited until a user here adopts it, as after a move.
            linkOrigin: linkOriginIsFenced(copy.linkOrigin) ? copy.linkOrigin : undefined,
          })
          .pipe(Effect.mapError(notContinued));
        return { threadId, projectId };
      }),
    );
  });

  return ThreadStandby.of({ save, find, continueHere });
});

export const layer = Layer.effect(ThreadStandby, make).pipe(Layer.provide(AuthSessions.layer));
