import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { threadStandbyOfferCopy } from "@t3tools/client-runtime/state/threadStandby";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate, useRouter } from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import { useMessages } from "gt-react";
import { HistoryIcon } from "lucide-react";
import { useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { threadStandbyEnvironment } from "../../state/threadStandby";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { EmptyDescription } from "../ui/empty";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

const NO_OFFER = Atom.make(null).pipe(Atom.withLabel("thread-standby:no-offer"));

/** Offers to continue `offlineThread` on a connected machine that keeps a copy of it. */
function useThreadStandbyOffer(offlineThread: ScopedThreadRef | null) {
  const m = useMessages();
  const navigate = useNavigate();
  const router = useRouter();
  const nowMinute = useNowMinute();
  const offer = useAtomValue(
    offlineThread === null ? NO_OFFER : threadStandbyEnvironment.offer(offlineThread),
  );
  const permitted = useAtomValue(
    threadStandbyEnvironment.continueThread.permissionAtom(offer?.environmentId ?? null),
  );
  const continueThread = useAtomCommand(threadStandbyEnvironment.continueThread, {
    reportFailure: false,
  });
  const [continuing, setContinuing] = useState<string | null>(null);
  if (offlineThread === null || offer === null) return null;
  const threadKey = scopedThreadKey(offlineThread);
  const copy = threadStandbyOfferCopy(offer, Date.parse(`${nowMinute}:00Z`), m);
  const continueThere = async () => {
    setContinuing(threadKey);
    const { pathname } = router.latestLocation;
    const result = await continueThread({
      environmentId: offer.environmentId,
      input: offlineThread,
    });
    setContinuing(null);
    if (result._tag === "Success") {
      // It can outlast the user's stay on this thread; leave wherever they went since.
      if (router.latestLocation.pathname !== pathname) return;
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(offer.environmentId, result.value.threadId)),
      });
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: copy.failed,
        ...(error instanceof Error ? { description: error.message } : {}),
      }),
    );
  };
  return {
    copy,
    permitted,
    continuing: continuing === threadKey,
    continueThere: () => void continueThere(),
  };
}

export function useThreadStandbyBannerItem(
  offlineThread: ScopedThreadRef | null,
): ComposerBannerStackItem | null {
  const offer = useThreadStandbyOffer(offlineThread);
  if (offlineThread === null || offer === null) return null;
  const { copy, permitted, continuing, continueThere } = offer;
  return {
    id: `thread-standby:${offlineThread.threadId}`,
    variant: "info",
    group: "environment",
    icon: <HistoryIcon />,
    title: copy.title,
    description: copy.detail,
    ...(permitted
      ? {
          actions: (
            <Button size="xs" variant="ghost" disabled={continuing} onClick={continueThere}>
              {copy.action}
            </Button>
          ),
        }
      : {}),
  };
}

/** The same offer where a thread this browser never loaded leaves no chat to show it in. */
export function ThreadStandbyOffer({
  offlineThread,
}: {
  readonly offlineThread: ScopedThreadRef | null;
}) {
  const offer = useThreadStandbyOffer(offlineThread);
  if (offer === null) return null;
  const { copy, permitted, continuing, continueThere } = offer;
  return (
    <>
      <EmptyDescription>
        {copy.title}. {copy.detail}
      </EmptyDescription>
      {permitted ? (
        <Button size="sm" disabled={continuing} onClick={continueThere}>
          {copy.action}
        </Button>
      ) : null}
    </>
  );
}
