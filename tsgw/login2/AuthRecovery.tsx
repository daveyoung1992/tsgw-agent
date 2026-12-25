"use client";

import { useLayoutEffect } from "react";
import { installAuthRecovery } from "./auth-recovery";

export function AuthRecovery() {
  useLayoutEffect(installAuthRecovery, []);
  return null;
}
