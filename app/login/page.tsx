"use client";

import Image from "next/image";
import { useEffect, useState, type FormEvent } from "react";
import { EyeIcon, EyeOffIcon } from "@/components/PasswordIcons";
import { I18nProvider, useI18n } from "@/hooks/useI18n";
import {
  getPiAccessCopy, oidcLoginHref, readPiAccessAuth, safeLoginDestination, submitPiAccessPassword, type PiAccessAuth,
} from "@/tsgw/login2";

function safeDestination(): string {
  const destination = new URLSearchParams(window.location.search).get("next");
  return safeLoginDestination(destination, window.location.origin);
}

function LoginForm() {
  const { locale, t } = useI18n();
  const [auth, setAuth] = useState<PiAccessAuth | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const copy = getPiAccessCopy(locale, "password", false, auth?.oidcDisplayName, auth?.passwordEnabled);
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    let active = true;
    void readPiAccessAuth(controller.signal).then((state) => {
      if (!active) return;
      if (state.authenticated) window.location.replace(safeDestination());
      else setAuth(state);
    }).catch(() => {
      if (active) setUnavailable(true);
    }).finally(() => clearTimeout(timeout));
    return () => {
      active = false;
      controller.abort();
      clearTimeout(timeout);
    };
  }, []);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!auth?.passwordEnabled || !password || busy) return;
    setBusy(true);
    setError("");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const result = await submitPiAccessPassword(password, controller.signal);
      if (!result.ok) {
        const { failure } = result;
        setError(failure.kind === "invalid" ? t("auth.invalidPassword")
          : failure.kind === "throttled" ? t("auth.tooManyAttempts", { seconds: failure.seconds })
          : t("auth.loginFailed"));
        return;
      }
      window.location.replace(safeDestination());
    } catch {
      setError(t("auth.loginFailed"));
    } finally {
      clearTimeout(timeout);
      setBusy(false);
    }
  };

  const visibilityLabel = showPassword ? t("auth.hidePassword") : t("auth.showPassword");

  return (
    <main className="web-login-page">
      <div className="web-login-shell">
        <header className="web-login-brand">
          <Image src="/icons/icon-192.png" width={52} height={52} alt="" priority />
          <div>
            <h1>Pi Web</h1>
            <p>{t("auth.prompt")}</p>
          </div>
        </header>
        <form className="web-login-form" onSubmit={submit}>
          {auth?.passwordEnabled && <div className="web-login-composer">
            <label className="web-login-label" htmlFor="web-login-password">{t("auth.password")}</label>
            <input
              id="web-login-password"
              type={showPassword ? "text" : "password"}
              value={password}
              onChange={(event) => {
                setPassword(event.target.value);
                if (!event.target.value) setShowPassword(false);
              }}
              placeholder={t("auth.password")}
              autoComplete="current-password"
              autoFocus
              required
              disabled={busy}
            />
            <button
              type="button"
              className="web-login-reveal"
              aria-label={visibilityLabel}
              title={visibilityLabel}
              onPointerDown={(event) => event.preventDefault()}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => setShowPassword((visible) => !visible)}
            >
              {showPassword ? <EyeOffIcon size={16} /> : <EyeIcon size={16} />}
            </button>
            <button type="submit" disabled={busy || !password}>
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <line x1="2" y1="7" x2="11" y2="7" />
                <polyline points="7.5 3 12 7 7.5 11" />
              </svg>
              {busy ? t("auth.loggingIn") : t("auth.logIn")}
            </button>
          </div>}
          {auth?.oidcEnabled && <button type="button" data-pi-oidc disabled={busy}
            style={{ marginTop: 12, width: "100%", justifyContent: "center", overflowWrap: "anywhere" }}
            onClick={() => window.location.assign(oidcLoginHref(safeDestination()))}>{copy.oidcLabel}</button>}
          {unavailable && <button type="button" onClick={() => window.location.reload()}>{copy.retry}</button>}
          <p className="web-login-error" role="alert" aria-live="polite">{unavailable ? t("auth.loginFailed") : error}</p>
        </form>
      </div>
    </main>
  );
}

export default function LoginPage() {
  return <I18nProvider><LoginForm /></I18nProvider>;
}
