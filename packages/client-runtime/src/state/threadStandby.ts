import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import {
  type ThreadStandbyCopy,
  type ThreadStandbyStatus,
  WS_METHODS,
} from "@t3tools/contracts/rpc";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { type M, msg, part, plural, select } from "gt-i18n";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { parseScopedThreadKey, scopedThreadKey } from "../environment/scoped.ts";
import { formatRelativeTimeSentence, type RelativeTimeSentence } from "../relativeTime.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/** A copy of a thread, and the connected environment that can continue it. */
export interface ThreadStandbyOffer extends ThreadStandbyCopy {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
}

/** Copies of threads kept on another environment, for while the thread's own is offline. */
export function createThreadStandbyEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>,
) {
  const find = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:thread-standby:find",
    tag: WS_METHODS.threadStandbyFind,
    staleTimeMs: 15_000,
  });
  const offer = Atom.family((key: string) => {
    const source = parseScopedThreadKey(key);
    return Atom.make((get): ThreadStandbyOffer | null => {
      if (source === null) return null;
      let newest: ThreadStandbyOffer | null = null;
      for (const [environmentId, { connection, entry, serverConfig }] of get(presentationsAtom)) {
        if (
          environmentId === source.environmentId ||
          connection.phase !== "connected" ||
          serverConfig?.environment.capabilities.threadStandby !== true
        ) {
          continue;
        }
        const found = get(find({ environmentId, input: source }));
        const copy = AsyncResult.isSuccess(found) ? found.value.copy : null;
        if (copy !== null && (newest === null || copy.savedAt > newest.savedAt)) {
          newest = { ...copy, environmentId, machine: entry.target.label };
        }
      }
      return newest;
    }).pipe(Atom.withLabel(`environment-data:thread-standby:offer:${key}`));
  });
  return {
    /** The newest copy a connected environment keeps of `source`. Read it while that is offline. */
    offer: (source: ScopedThreadRef) => offer(scopedThreadKey(source)),
    status: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:thread-standby:status",
      tag: WS_METHODS.threadStandbyStatus,
      staleTimeMs: 5_000,
      refreshIntervalMs: 30_000,
    }),
    continueThread: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread-standby:continue",
      tag: WS_METHODS.threadStandbyContinue,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.environmentId, input.threadId]),
      },
    }),
  };
}

/** The linked machines that can keep copies: a read-only link may not send any. */
export const standbyChoices = (links: ReadonlyArray<PeerLinkSummary>) =>
  links.filter((link) => link.access !== "read-only");

export const THREAD_STANDBY_LABEL = msg("Offline copies");
export const THREAD_STANDBY_DESCRIPTION = msg(
  "Keeps a current copy of this machine's threads and their code on a linked machine. When this one goes offline, open a thread to continue it there.",
);

const savedSentence: RelativeTimeSentence = ({ unit, count }) =>
  msg`Saved ${select(
    { unit },
    {
      now: "just now",
      minutes: part`${{ count }}m ago`,
      hours: part`${{ count }}h ago`,
      other: part`${{ count }}d ago`,
    },
  )}. Later work is only on the offline machine.`;

const lastCopySentence: RelativeTimeSentence = ({ unit, count }) =>
  msg`Last copy ${select(
    { unit },
    {
      now: "just now",
      minutes: part`${{ count }}m ago`,
      hours: part`${{ count }}h ago`,
      other: part`${{ count }}d ago`,
    },
  )}`;

export const threadStandbyOfferCopy = (offer: ThreadStandbyOffer, nowMs: number, resolve: M) => ({
  title: resolve(msg`${{ machine: offer.machine }} has a copy of this thread`),
  detail: formatRelativeTimeSentence(offer.savedAt, savedSentence, resolve, nowMs),
  action: resolve(msg`Continue on ${{ machine: offer.machine }}`),
  failed: resolve(msg("Could not continue the thread")),
});

/** Null while the status is still about the machine chosen before `chosen`. */
export function threadStandbyStatusText(
  status: ThreadStandbyStatus,
  chosen: EnvironmentId | null,
  nowMs: number,
  resolve: M,
): { readonly text: string; readonly failed: boolean } | null {
  if (chosen === null || status.environmentId !== chosen) return null;
  if (status.failed > 0) {
    const count = status.failed;
    return {
      text: resolve(
        msg`${plural({ count }, { one: part`${{ count }} thread is not copied`, other: part`${{ count }} threads are not copied` })}: ${{ reason: status.lastError ?? "" }}`,
      ),
      failed: true,
    };
  }
  return {
    text:
      status.lastSavedAt === null
        ? resolve(msg("No thread copied yet"))
        : formatRelativeTimeSentence(status.lastSavedAt, lastCopySentence, resolve, nowMs),
    failed: false,
  };
}
