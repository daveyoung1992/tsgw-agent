import { NextResponse } from "next/server";
import { readAppUpdate } from "@/lib/app-update-status";
import { errorMessage } from "@/lib/errors";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    return NextResponse.json(await readAppUpdate());
  } catch (error) {
    return NextResponse.json(
      { error: errorMessage(error) },
      { status: 502 },
    );
  }
}
