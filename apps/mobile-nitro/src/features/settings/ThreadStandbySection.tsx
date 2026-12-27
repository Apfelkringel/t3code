import { useAtomValue } from "@effect/atom-react";
import { minuteTick } from "@t3tools/client-runtime/clock";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  standbyChoices,
  THREAD_STANDBY_DESCRIPTION,
  THREAD_STANDBY_LABEL,
  threadStandbyStatusText,
} from "@t3tools/client-runtime/state/threadStandby";
import { AuthAccessReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useState, useSyncExternalStore } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { peerLinkEnvironment, threadStandbyEnvironment } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ChoiceRow } from "./controls.tsx";

const NO_STATUS = Atom.make(AsyncResult.initial<never>());

/** apps/mobile's ThreadStandbySection: the linked machine that keeps copies of this one's threads. */
export function ThreadStandbySection(props: { readonly environmentId: EnvironmentId }) {
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(props.environmentId),
    (config) =>
      config?.environment.capabilities.threadStandby === true && offersLinkedEnvironments(config),
  );
  const canRead = useEnvironmentScope(props.environmentId, AuthAccessReadScope);
  return supported && canRead ? <StandbyChoices environmentId={props.environmentId} /> : null;
}

function StandbyChoices({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const minute = useSyncExternalStore(minuteTick.subscribe, minuteTick.getSnapshot);
  const links = useAtomValue(peerLinkEnvironment.list({ environmentId, input: {} }));
  const chosen = useAtomValue(
    serverEnvironment.settingsValueAtom(environmentId),
    (settings) => settings?.threadStandbyEnvironmentId ?? null,
  );
  const canWrite = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const result = useAtomValue(
    chosen === null ? NO_STATUS : threadStandbyEnvironment.status({ environmentId, input: {} }),
  );
  const [failed, setFailed] = useState(false);
  const choices = standbyChoices(AsyncResult.getOrElse(links, () => null)?.links ?? []);
  if (choices.length === 0 && chosen === null) return null;
  const status =
    result._tag === "Success"
      ? threadStandbyStatusText(result.value, chosen, Date.parse(`${minute}:00Z`), m)
      : null;
  const choose = (next: EnvironmentId | null) => {
    setFailed(false);
    void runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
      environmentId,
      input: { patch: { threadStandbyEnvironmentId: next } },
    }).then((saved) => setFailed(saved._tag !== "Success"));
  };
  return (
    <GroupedSection
      title={m(THREAD_STANDBY_LABEL)}
      footer={[status?.failed ? null : status?.text, m(THREAD_STANDBY_DESCRIPTION)]
        .filter(Boolean)
        .join("\n")}
      problem={
        failed
          ? m(msg("The action could not be completed. Try again."))
          : status?.failed
            ? status.text
            : undefined
      }
    >
      <ChoiceRow
        title={m(msg("Off"))}
        selected={chosen === null}
        disabled={!canWrite}
        onPress={() => choose(null)}
      />
      {choices.map((link) => (
        <ChoiceRow
          key={link.environmentId}
          title={link.label}
          selected={chosen === link.environmentId}
          disabled={!canWrite}
          onPress={() => choose(link.environmentId)}
        />
      ))}
      {chosen !== null && choices.every((link) => link.environmentId !== chosen) ? (
        <ChoiceRow title={m(msg("Not linked"))} selected disabled onPress={() => undefined} />
      ) : null}
    </GroupedSection>
  );
}
