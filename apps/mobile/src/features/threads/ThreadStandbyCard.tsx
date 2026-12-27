import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { threadStandbyOfferCopy } from "@t3tools/client-runtime/state/threadStandby";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { useNowMinuteMs } from "../../lib/clock";
import { useDelayedStatus } from "../../lib/useDelayedStatus";
import { useEnvironmentPresentation } from "../../state/presentation";
import { threadStandbyEnvironment } from "../../state/threadStandby";
import { useAtomCommand } from "../../state/use-atom-command";

/** A reconnect this short is no reason to continue elsewhere. */
const OFFLINE_SETTLE_MS = 2_000;

/** Offers to continue a thread whose machine is offline on a connected one that has a copy. */
export function ThreadStandbyCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const { presentation } = useEnvironmentPresentation(props.environmentId);
  const source = scopeThreadRef(props.environmentId, props.threadId);
  const offline = useDelayedStatus(
    scopedThreadKey(source),
    presentation?.connection.phase !== "connected" ? true : null,
    OFFLINE_SETTLE_MS,
  );
  return offline ? <StandbyOffer key={scopedThreadKey(source)} source={source} /> : null;
}

function StandbyOffer({ source }: { readonly source: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const nowMs = useNowMinuteMs();
  const offer = useAtomValue(threadStandbyEnvironment.offer(source));
  const permitted = useAtomValue(
    threadStandbyEnvironment.continueThread.permissionAtom(offer?.environmentId ?? null),
  );
  const continueThread = useAtomCommand(threadStandbyEnvironment.continueThread, {
    reportFailure: false,
  });
  const [continuing, setContinuing] = useState(false);
  if (offer === null) return null;
  const copy = threadStandbyOfferCopy(offer, nowMs, m);
  const continueThere = async () => {
    setContinuing(true);
    const result = await continueThread({ environmentId: offer.environmentId, input: source });
    setContinuing(false);
    if (result._tag === "Success") {
      const state = navigation.getState();
      const shown = state?.routes[state.index]?.params;
      // It can outlast the user's stay on this thread, and picking another in the sidebar swaps the
      // params of this same route.
      if (
        !navigation.isFocused() ||
        shown === undefined ||
        !("threadId" in shown) ||
        shown.threadId !== source.threadId
      ) {
        return;
      }
      navigation.dispatch(
        StackActions.replace("Thread", {
          environmentId: offer.environmentId,
          threadId: result.value.threadId,
        }),
      );
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    Dialog.alert(copy.failed, failure instanceof Error ? failure.message : gt`Try again.`);
  };
  return (
    <View className="mx-3 mb-2 gap-2 rounded-xl border border-border-subtle bg-screen p-3">
      <Text className="text-sm font-t3-bold text-foreground">{copy.title}</Text>
      <Text className="text-sm text-foreground-secondary">{copy.detail}</Text>
      {permitted ? (
        <Button
          label={copy.action}
          size="compact"
          tone="primary"
          loading={continuing}
          onPress={() => void continueThere()}
        />
      ) : null}
    </View>
  );
}
