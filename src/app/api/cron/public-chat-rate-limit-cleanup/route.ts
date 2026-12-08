import { connection } from "next/server";
import { runPublicChatRateLimitCleanup } from "@/lib/publicChatRateLimitCleanup";

export const maxDuration = 10;

export async function GET(request: Request) {
  await connection();

  const result = await runPublicChatRateLimitCleanup(request);
  return Response.json(result.body, { status: result.status });
}
