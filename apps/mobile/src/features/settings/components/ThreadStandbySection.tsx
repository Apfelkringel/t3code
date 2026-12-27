import { useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  standbyChoices,
  THREAD_STANDBY_DESCRIPTION,
  THREAD_STANDBY_LABEL,
  threadStandbyStatusText,
} from "@t3tools/client-runtime/state/threadStandby";
import { AuthAccessReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react-native";

import { useNowMinuteMs } from "../../../lib/clock";
import { useEnvironmentServerConfig } from "../../../state/entities";
import { peerLinkEnvironment } from "../../../state/peerLinks";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useEnvironmentScope } from "../../../state/session";
import { threadStandbyEnvironment } from "../../../state/threadStandby";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsSection } from "./SettingsSection";
import { SettingsSelectRow } from "./SettingsSelectRow";

const OFF = "off";

/** Which linked machine keeps copies of this one's threads for when it goes offline. */
export function ThreadStandbySection(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = useNowMinuteMs();
  const config = useEnvironmentServerConfig(props.environmentId);
  const canWrite = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(props.environmentId),
  );
  const update = useAtomCommand(serverEnvironment.updateSettings, "offline copies update");
  const canRead = useEnvironmentScope(props.environmentId, AuthAccessReadScope);
  const supported =
    canRead &&
    config?.environment.capabilities.threadStandby === true &&
    offersLinkedEnvironments(config);
  const links = useEnvironmentQuery(
    supported ? peerLinkEnvironment.list({ environmentId: props.environmentId, input: {} }) : null,
  );
  const chosen = config?.settings.threadStandbyEnvironmentId ?? null;
  const status = useEnvironmentQuery(
    supported && chosen !== null
      ? threadStandbyEnvironment.status({ environmentId: props.environmentId, input: {} })
      : null,
  );
  const choices = standbyChoices(links.data?.links ?? []);
  if (!supported || links.data === null || (choices.length === 0 && chosen === null)) return null;
  const options = [
    { id: OFF, title: gt`Off` },
    ...choices.map((link) => ({ id: link.environmentId as string, title: link.label })),
  ];
  const selected = chosen ?? OFF;
  const state =
    status.data === null ? undefined : threadStandbyStatusText(status.data, chosen, nowMs, m)?.text;
  return (
    <SettingsSection footer={[state, m(THREAD_STANDBY_DESCRIPTION)].filter(Boolean).join("\n")}>
      <SettingsSelectRow
        label={m(THREAD_STANDBY_LABEL)}
        value={options.find((option) => option.id === selected)?.title ?? gt`Not linked`}
        actions={
          canWrite
            ? options.map((option) => ({
                ...option,
                state: option.id === selected ? ("on" as const) : undefined,
              }))
            : []
        }
        onSelect={(id) =>
          void update({
            environmentId: props.environmentId,
            input: {
              patch: {
                threadStandbyEnvironmentId:
                  choices.find((link) => link.environmentId === id)?.environmentId ?? null,
              },
            },
          })
        }
      />
    </SettingsSection>
  );
}
