import { NextResponse, type NextRequest } from "next/server";
import { getEmployeeSession } from "@/lib/employee/session";
import { isSameOriginRequest } from "@/lib/http/origin";
import { createClient } from "@/lib/supabase/server";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface NotificationRow {
  id: string;
  notification_type: string;
  message: string;
  read_at: string | null;
  created_at: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorResponse(status: number, error: string): Response {
  return NextResponse.json({ error }, { status, headers: { "Cache-Control": "no-store" } });
}

export async function GET() {
  const session = await getEmployeeSession();
  if (!session) {
    return errorResponse(401, "Employee authentication is required.");
  }

  try {
    const supabase = await createClient();
    const [notificationsResult, unreadResult] = await Promise.all([
      supabase
        .from("employee_notifications")
        .select("id, notification_type, message, read_at, created_at")
        .eq("recipient_user_id", session.user.id)
        .order("created_at", { ascending: false })
        .limit(30),
      supabase
        .from("employee_notifications")
        .select("id", { count: "exact", head: true })
        .eq("recipient_user_id", session.user.id)
        .is("read_at", null),
    ]);

    if (notificationsResult.error || unreadResult.error) {
      console.error("[employee_notifications] list failed", {
        code: notificationsResult.error?.code ?? unreadResult.error?.code ?? null,
      });
      return errorResponse(502, "Notifications are temporarily unavailable.");
    }

    const rows = (notificationsResult.data ?? []) as NotificationRow[];
    return NextResponse.json(
      {
        notifications: rows.map((row) => ({
          id: row.id,
          type: row.notification_type,
          message: row.message,
          readAt: row.read_at,
          createdAt: row.created_at,
        })),
        unreadCount: unreadResult.count ?? 0,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch {
    console.error("[employee_notifications] list request failed");
    return errorResponse(502, "Notifications are temporarily unavailable.");
  }
}

export async function PATCH(request: NextRequest) {
  if (!isSameOriginRequest(request)) {
    return errorResponse(403, "Invalid request origin");
  }

  const session = await getEmployeeSession();
  if (!session) {
    return errorResponse(401, "Employee authentication is required.");
  }

  if (!request.headers.get("content-type")?.includes("application/json")) {
    return errorResponse(415, "JSON is required.");
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return errorResponse(400, "Invalid JSON request body.");
  }

  if (
    !isRecord(payload) ||
    Object.keys(payload).length !== 1 ||
    typeof payload.notificationId !== "string" ||
    !UUID_PATTERN.test(payload.notificationId)
  ) {
    return errorResponse(400, "A valid notification ID is required.");
  }

  try {
    const supabase = await createClient();
    const result = await supabase.rpc("mark_employee_notification_read", {
      p_notification_id: payload.notificationId,
    });

    if (result.error) {
      console.error("[employee_notifications] mark-read failed", {
        code: result.error.code ?? null,
      });
      return errorResponse(502, "The notification could not be marked as read.");
    }
    if (result.data !== true) {
      return errorResponse(404, "Notification not found.");
    }

    return NextResponse.json(
      { ok: true },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch {
    console.error("[employee_notifications] mark-read request failed");
    return errorResponse(502, "The notification could not be marked as read.");
  }
}
