import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { minuteTick } from "@t3tools/client-runtime/clock";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { threadStandbyOfferCopy } from "@t3tools/client-runtime/state/threadStandby";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { useState, useSyncExternalStore } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useSlow } from "../../lib/useSlow.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { threadStandbyEnvironment } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";

/** A reconnect this short is no reason to continue elsewhere. */
const OFFLINE_SETTLE_MS = 2_000;

/** apps/mobile's ThreadStandbyCard: continues a thread whose machine is offline from its copy. */
export function ThreadStandbyCard(props: { readonly threadRef: ScopedThreadRef }) {
  const { environmentId, threadId } = props.threadRef;
  const offline = useAtomValue(
    environmentPresentations.presentationAtom(environmentId),
    (presentation) => presentation?.connection.phase !== "connected",
  );
  const settled = useSlow(offline, OFFLINE_SETTLE_MS);
  const source = scopeThreadRef(environmentId, threadId);
  return settled ? <StandbyOffer key={scopedThreadKey(source)} source={source} /> : null;
}

function StandbyOffer({ source }: { readonly source: ScopedThreadRef }) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const minute = useSyncExternalStore(minuteTick.subscribe, minuteTick.getSnapshot);
  const offer = useAtomValue(threadStandbyEnvironment.offer(source));
  const permitted = useAtomValue(
    threadStandbyEnvironment.continueThread.permissionAtom(offer?.environmentId ?? null),
  );
  const [continuing, setContinuing] = useState(false);
  if (offer === null) return null;
  const copy = threadStandbyOfferCopy(offer, Date.parse(`${minute}:00Z`), m);
  const continueThere = async () => {
    setContinuing(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      threadStandbyEnvironment.continueThread,
      { environmentId: offer.environmentId, input: source },
      { reportFailure: false },
    );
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
      navigation.replace("Thread", {
        environmentId: offer.environmentId,
        threadId: result.value.threadId,
        title: offer.title,
        subtitle: "",
      });
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    alert(copy.failed, failure instanceof Error ? failure.message : mNow(msg("Try again.")));
  };
  return (
    <View
      layout={{ gap: 8, padding: 12, borderWidth: 1 }}
      style={{ background: theme.screen, borderColor: theme.borderSubtle, cornerRadius: 12 }}
    >
      <Text fontSize={14} fontWeight="bold" color={theme.foreground}>
        {copy.title}
      </Text>
      <Text fontSize={14} color={theme.secondary}>
        {copy.detail}
      </Text>
      {permitted ? (
        <Button
          label={continuing ? m(msg("Working…")) : copy.action}
          compact
          tone="primary"
          disabled={continuing}
          onPress={() => void continueThere()}
        />
      ) : null}
    </View>
  );
}
