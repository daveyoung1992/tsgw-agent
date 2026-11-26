import type { DebugServerReading } from "@/components/debug-panel-state";
import type { LiveModelReadings } from "./live-model-observer";
import type { ObserverTelemetry } from "./ObserverPanel";
import type { ResourceReadings } from "./resource-observer";

type DiagnosticObservation = ObserverTelemetry & {
  hidden: boolean;
  now: number;
  catalogError: boolean;
  catalogReceivedAt: number | null;
};

export function debugDiagnosticSnapshot(
  server: DebugServerReading,
  resources: ResourceReadings,
  liveModels: LiveModelReadings,
  observation: DiagnosticObservation,
) {
  const { reply, receivedAt, roundTripMs, failure, requests, failures, consecutiveFailures } = server;
  return {
    ...(reply && { now: reply.now, server: reply.server, sessions: reply.sessions, session: null }),
    resources,
    liveModels,
    observation: { ...observation, receivedAt, roundTripMs, failure, requests, failures, consecutiveFailures },
  };
}
