import { createThreadStandbyEnvironmentAtoms } from "@t3tools/client-runtime/state/threadStandby";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations } from "./presentation";

export const threadStandbyEnvironment = createThreadStandbyEnvironmentAtoms(
  connectionAtomRuntime,
  environmentPresentations.presentationsAtom,
);
