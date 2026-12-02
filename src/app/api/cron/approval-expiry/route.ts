import { connection } from "next/server";
import { runApprovalExpiryCron } from "@/lib/employee/approvalExpiryCron";

export async function GET(request: Request) {
  await connection();

  const result = await runApprovalExpiryCron(request);
  return Response.json(result.body, { status: result.status });
}
