"use client";

import { useState, type SubmitEvent } from "react";
import { I18nProvider, useI18n } from "@/hooks/useI18n";
import { PiAccessScene } from "./PiAccessScene";
import { PiAccessAudio } from "./PiAccessAudio";
import { getPiAccessCopy } from "./pi-access-copy";
import { oidcLoginHref } from "./login-navigation";
import { usePiAccess } from "./usePiAccess";

const PI_ACCESS_IDENTITY_ID = "9527";

function PiLoginContent() {
  const { locale: piLocale, t: piTranslate } = useI18n();
  const { piPhase, piBusy, piFailure, piFallbackHref, piSubmit, piSourceIp, piAuth, piDestination, piAudioRef, piStart } = usePiAccess();
  const [piPassword, setPiPassword] = useState("");
  const piAuthenticated = !!piAuth?.authenticated;
  const piPromptPassword = !piAuthenticated && !!piAuth?.passwordEnabled;
  const piShowOidc = !piAuthenticated && !!piAuth?.oidcEnabled;
  const piCopy = getPiAccessCopy(piLocale, piPhase, piAuthenticated, piAuth?.oidcDisplayName, piAuth?.passwordEnabled);
  const piAfterLogin = ["request", "read", "verified", "welcome", "handoff"].includes(piPhase);
  const piError = !piFailure ? "" : piFailure.kind === "invalid" ? piTranslate("auth.invalidPassword")
    : piFailure.kind === "oidc" ? piCopy.oidcFailed
    : piFailure.kind === "expired" ? piCopy.sessionExpired
    : piFailure.kind === "throttled" ? piTranslate("auth.tooManyAttempts", { seconds: piFailure.seconds })
    : piTranslate("auth.loginFailed");

  const piHandleSubmit = async (piEvent: SubmitEvent<HTMLFormElement>) => {
    piEvent.preventDefault();
    if ((piAuthenticated || piPassword) && await piSubmit(piPassword)) setPiPassword("");
  };

  return (
    <PiAccessScene
      phase={piPhase} title={piCopy.title} subtitle={piCopy.subtitle} log={piCopy.log}
      logSubtitle={piCopy.logSubtitle} sourceIp={piSourceIp} showOidc={piShowOidc}
      fallbackHref={piFallbackHref} fallbackLabel={piAfterLogin ? piCopy.enter : piCopy.original}
      audioControl={<PiAccessAudio piPhase={piPhase} piPromptPassword={piPromptPassword} piAudioRef={piAudioRef}
        piEnableLabel={piCopy.enableAudio} piMuteLabel={piCopy.muteAudio} />}
      openingControl={piPhase === "checking" || piPhase === "ready" ? <div>
        {piError && <p role="alert">{piError}</p>}
        {piPhase === "ready" ? <button type="button" data-pi-start
          onClick={(piEvent) => { if (piEvent.isTrusted) piStart(); }}>{piCopy.start}</button>
          : piError ? <button type="button" onClick={() => window.location.reload()}>{piCopy.retry}</button>
          : <p role="status">{piCopy.loading}</p>}
      </div> : undefined}
    >
      <form data-pi-access-form onSubmit={piHandleSubmit} aria-busy={piBusy}>
        <div data-pi-identity-card role="group" aria-label={piCopy.identityCard}>
          {(piAuthenticated || piPromptPassword) && <div data-pi-identity-row>
            {piAuthenticated ? (
              <><span>{piCopy.identityToken}</span><b data-pi-existing-session>••••••••</b></>
            ) : (
              <>
                <label htmlFor="pi-access-password">{piCopy.identityToken}</label>
                <input
                  id="pi-access-password" name="password" type="password" autoComplete="current-password"
                  autoFocus required value={piPassword} disabled={piBusy} aria-describedby="pi-access-error"
                  aria-invalid={piFailure?.kind === "invalid" || undefined}
                  onChange={(piEvent) => setPiPassword(piEvent.target.value)}
                  onKeyDown={(piEvent) => {
                    if (piEvent.key === "Enter" && piEvent.nativeEvent.isComposing) piEvent.preventDefault();
                  }}
                />
              </>
            )}
          </div>}
          <div data-pi-identity-row><span>{piCopy.identityNumber}</span><b data-pi-identity-number>{PI_ACCESS_IDENTITY_ID}</b></div>
          <div data-pi-identity-row><span>{piCopy.accessLevel}</span><b>3</b></div>
        </div>
        {(piAuthenticated || piPromptPassword) && <button type="submit" disabled={piBusy || (!piAuthenticated && !piPassword)}>
          <span>{piBusy ? piTranslate("auth.loggingIn") : piAuthenticated ? piCopy.clickEnter : piCopy.confirmIdentity}</span>
          <span aria-hidden="true">{piAuthenticated ? "CLICK TO ENTER" : "CONFIRM IDENTITY"}</span>
        </button>}
        {piShowOidc && <button type="button" data-pi-oidc disabled={piBusy}
          onClick={() => window.location.assign(oidcLoginHref(piDestination))}>
          <span>{piCopy.oidcLabel}</span><span aria-hidden="true">↗</span>
        </button>}
        <p id="pi-access-error" role="alert" aria-live="polite">{piError}</p>
      </form>
    </PiAccessScene>
  );
}

export default function PiLoginPage() {
  return <I18nProvider><PiLoginContent /></I18nProvider>;
}
