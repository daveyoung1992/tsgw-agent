"use client";

import NextError from "next/error";
import { useEffect } from "react";
import { logAgentError } from "./cat-monitoring";

export default function GlobalError({ error }: { error: Error & { digest?: string } }) {
  useEffect(() => {
    logAgentError(error, { source: "react-render", digest: error.digest });
  }, [error]);

  return (
    <html lang="en">
      <body><NextError statusCode={0} /></body>
    </html>
  );
}
