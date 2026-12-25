import { useCallback, useEffect, useRef, useState } from "react";
import { safeLoginDestination } from "./login-navigation";
import { readPiAccessAuth, submitPiAccessPassword, type PiAccessAuth, type PiAccessFailure } from "./pi-access-auth";
import type { PiAccessPhase } from "./PiAccessScene";
import { preloadPiAccessVoices } from "./pi-access-voices";

const piMotionQuery = "(prefers-reduced-motion: reduce)";

const piTimedPhases: Partial<Record<PiAccessPhase, { next: PiAccessPhase; delay: number }>> = {
  intro: { next: "wash", delay: 3400 },
  wash: { next: "permission", delay: 1020 },
  permission: { next: "password", delay: 2600 },
  request: { next: "read", delay: 1600 },
  read: { next: "verified", delay: 4900 },
  verified: { next: "welcome", delay: 4500 },
  welcome: { next: "handoff", delay: 3900 },
};

export function usePiAccess() {
  const [piPhase, setPiPhase] = useState<PiAccessPhase>("checking");
  const [piBusy, setPiBusy] = useState(false);
  const [piAuth, setPiAuth] = useState<PiAccessAuth | null>(null);
  const [piSourceIp, setPiSourceIp] = useState("");
  const [piFailure, setPiFailure] = useState<PiAccessFailure | null>(null);
  const [piFallbackHref, setPiFallbackHref] = useState("/login");
  const piAudioRef = useRef<HTMLAudioElement>(null);
  const piStartedRef = useRef(false);
  const [piDestination, setPiDestination] = useState("/");
  const piClassicHrefRef = useRef("/login");
  const piPendingRef = useRef<AbortController | null>(null);
  const piMountedRef = useRef(false);
  const piSubmittingRef = useRef(false);
  const piAuthenticatedRef = useRef(false);

  useEffect(() => {
    piMountedRef.current = true;
    const piController = new AbortController();
    piPendingRef.current = piController;
    const params = new URLSearchParams(window.location.search);
    const next = safeLoginDestination(params.get("next"), window.location.origin);
    setPiDestination(next);
    const piClassicHref = "/login?" + new URLSearchParams({ next });
    piClassicHrefRef.current = piClassicHref;
    setPiFallbackHref(piClassicHref);
    const piMotion = window.matchMedia(piMotionQuery);
    const piMotionChange = () => {
      if (piMotion.matches) {
        setPiPhase((piCurrent) => {
          if (piCurrent === "checking" || piCurrent === "ready") return piCurrent;
          return piAuthenticatedRef.current && ["request", "read", "verified", "welcome", "handoff"].includes(piCurrent)
            ? "handoff" : "password";
        });
      }
    };
    piMotion.addEventListener("change", piMotionChange);
    const piTimeout = window.setTimeout(() => piController.abort(), 15000);
    void Promise.all([
      readPiAccessAuth(piController.signal, (piIp) => {
        if (!piController.signal.aborted) setPiSourceIp(piIp);
      }),
      preloadPiAccessVoices(piController.signal),
    ]).then(([auth]) => {
      if (piController.signal.aborted) return;
      piAuthenticatedRef.current = auth.authenticated;
      setPiAuth(auth);
      if (params.get("error") === "oidc") setPiFailure({ kind: "oidc" });
      setPiPhase("ready");
    }).catch(() => {
      if (piPendingRef.current === piController) setPiFailure({ kind: "failed" });
    }).finally(() => {
      window.clearTimeout(piTimeout);
      if (piPendingRef.current === piController) piPendingRef.current = null;
    });
    return () => {
      piMountedRef.current = false;
      piPendingRef.current?.abort();
      piPendingRef.current = null;
      piController.abort();
      window.clearTimeout(piTimeout);
      piMotion.removeEventListener("change", piMotionChange);
    };
  }, []);

  useEffect(() => {
    if (piPhase === "handoff") {
      const piTimer = window.setTimeout(() => {
        if (piAuthenticatedRef.current) window.location.replace(piDestination);
      }, 780);
      return () => window.clearTimeout(piTimer);
    }
    const piStep = piTimedPhases[piPhase];
    if (!piStep) return;
    // Presentation only: let a started cue finish before changing its source.
    // request/read share a clip; do not hold their internal visual transition.
    // Autoplay rejection, mute, hidden pages and failures retain timed progress.
    const piDeadline = performance.now() + piStep.delay + 5000;
    let piTimer: number;
    const piAdvance = () => {
      const piAudio = piAudioRef.current;
      if (piPhase !== "request" && piAudio && !piAudio.paused && !piAudio.ended
        && !piAudio.error && !piAudio.muted && !document.hidden && performance.now() < piDeadline) {
        piTimer = window.setTimeout(piAdvance, 100);
      } else setPiPhase(piStep.next);
    };
    piTimer = window.setTimeout(piAdvance, piStep.delay);
    return () => window.clearTimeout(piTimer);
  }, [piPhase, piDestination]);

  const piStart = useCallback(() => {
    if (!piMountedRef.current || piPhase !== "ready" || piStartedRef.current) return;
    piStartedRef.current = true;
    // The ready screen already owns the connected clip. Start it synchronously
    // inside the trusted gesture, not later in a React effect.
    const piAudio = piAudioRef.current;
    const reduced = window.matchMedia(piMotionQuery).matches;
    if (!reduced && piAudio && !piAudio.muted) void piAudio.play().catch(() => {});
    setPiPhase(reduced ? "password" : "intro");
  }, [piPhase]);

  useEffect(() => {
    if (piPhase !== "ready") return;
    const piInteract = (piEvent: MouseEvent | KeyboardEvent) => {
      if (!piEvent.isTrusted || piEvent.defaultPrevented) return;
      if (piEvent.target instanceof Element
        && piEvent.target.closest("a, input, textarea, select, [data-pi-audio-control]")) return;
      if (piEvent instanceof KeyboardEvent) {
        if (piEvent.repeat || piEvent.isComposing || piEvent.ctrlKey || piEvent.altKey || piEvent.metaKey
          || ["Tab", "Shift", "Control", "Alt", "Meta", "Escape"].includes(piEvent.key)) return;
        piEvent.preventDefault();
      }
      piStart();
    };
    document.addEventListener("click", piInteract);
    document.addEventListener("keydown", piInteract);
    return () => {
      document.removeEventListener("click", piInteract);
      document.removeEventListener("keydown", piInteract);
    };
  }, [piPhase, piStart]);

  const piSubmit = useCallback(async (piPassword: string): Promise<boolean> => {
    if (!piMountedRef.current || piSubmittingRef.current || piPhase !== "password" || !piAuth) return false;
    if (!piAuth.authenticated && (!piAuth.passwordEnabled || !piPassword)) return false;
    piSubmittingRef.current = true;
    const piController = new AbortController();
    piPendingRef.current = piController;
    const piTimeout = window.setTimeout(() => piController.abort(), 15000);
    setPiBusy(true);
    setPiFailure(null);
    try {
      const refreshed = piAuth.authenticated ? await readPiAccessAuth(piController.signal) : null;
      const piResult = refreshed
        ? { ok: refreshed.authenticated, failure: { kind: "expired" as const } }
        : await submitPiAccessPassword(piPassword, piController.signal);
      if (piPendingRef.current !== piController) return false;
      if (piController.signal.aborted) throw new Error("Pi Web login timed out");
      if (!piResult.ok) {
        piAuthenticatedRef.current = false;
        if (refreshed) setPiAuth(refreshed);
        setPiFallbackHref(piClassicHrefRef.current);
        setPiFailure(piResult.failure);
        return false;
      }
      piAuthenticatedRef.current = true;
      setPiFallbackHref(piDestination);
      // A media change event can arrive after a fast login response.
      if (window.matchMedia(piMotionQuery).matches) window.location.replace(piDestination);
      else setPiPhase("request");
      return true;
    } catch {
      if (piPendingRef.current === piController) setPiFailure({ kind: "failed" });
      return false;
    } finally {
      window.clearTimeout(piTimeout);
      if (piPendingRef.current === piController) {
        piPendingRef.current = null;
        piSubmittingRef.current = false;
        setPiBusy(false);
      }
    }
  }, [piPhase, piAuth, piDestination]);

  return { piPhase, piBusy, piFailure, piFallbackHref, piSubmit, piSourceIp, piAuth, piDestination, piAudioRef, piStart };
}
