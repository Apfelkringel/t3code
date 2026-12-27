import { useAtomValue } from "@effect/atom-react";
import {
  standbyChoices,
  THREAD_STANDBY_DESCRIPTION,
  THREAD_STANDBY_LABEL,
  threadStandbyStatusText,
} from "@t3tools/client-runtime/state/threadStandby";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import { useGT, useMessages } from "gt-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { threadStandbyEnvironment } from "../../state/threadStandby";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow } from "./settingsLayout";

const OFF = "off";

/** Which linked machine keeps copies of this one's threads for when it goes offline. */
export function ThreadStandbySetting({
  environmentId,
  links,
}: {
  readonly environmentId: EnvironmentId;
  readonly links: ReadonlyArray<PeerLinkSummary>;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMinute = useNowMinute();
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.threadStandby === true,
  );
  const canWrite = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const chosen = useEnvironmentSettings(
    environmentId,
    (settings) => settings.threadStandbyEnvironmentId,
  );
  const update = useUpdateEnvironmentSettings(environmentId);
  const status = useEnvironmentQuery(
    supported && chosen !== null
      ? threadStandbyEnvironment.status({ environmentId, input: {} })
      : null,
  );
  const choices = standbyChoices(links);
  if (!supported || (choices.length === 0 && chosen === null)) return null;
  const labelOf = (id: string | null) =>
    id === null || id === OFF
      ? gt`Off`
      : (links.find((link) => link.environmentId === id)?.label ?? gt`Not linked`);
  return (
    <SettingsRow
      title={m(THREAD_STANDBY_LABEL)}
      description={m(THREAD_STANDBY_DESCRIPTION)}
      status={
        status.data === null
          ? undefined
          : threadStandbyStatusText(status.data, chosen, Date.parse(`${nowMinute}:00Z`), m)?.text
      }
      control={
        <Select
          value={chosen ?? OFF}
          disabled={!canWrite}
          onValueChange={(value) =>
            update({
              threadStandbyEnvironmentId:
                choices.find((link) => link.environmentId === value)?.environmentId ?? null,
            })
          }
        >
          <SelectTrigger size="sm" aria-label={m(THREAD_STANDBY_LABEL)}>
            <SelectValue>{labelOf}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value={OFF}>{gt`Off`}</SelectItem>
            {choices.map((link) => (
              <SelectItem key={link.environmentId} value={link.environmentId}>
                {link.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
