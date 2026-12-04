"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Bell, Check, LoaderCircle } from "lucide-react";

const notificationTypes = [
  "ai_task_approval_pending",
  "ai_task_approved",
  "ai_task_rejected",
  "ai_task_created",
] as const;

type NotificationType = (typeof notificationTypes)[number];

interface EmployeeNotification {
  id: string;
  type: NotificationType;
  message: string;
  readAt: string | null;
  createdAt: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNotificationType(value: unknown): value is NotificationType {
  return (
    typeof value === "string" &&
    (notificationTypes as readonly string[]).includes(value)
  );
}

function parseNotifications(value: unknown): {
  notifications: EmployeeNotification[];
  unreadCount: number;
} | null {
  if (!isRecord(value) || !Array.isArray(value.notifications)) return null;
  if (!Number.isSafeInteger(value.unreadCount) || (value.unreadCount as number) < 0) {
    return null;
  }

  const notifications: EmployeeNotification[] = [];
  for (const candidate of value.notifications) {
    if (
      !isRecord(candidate) ||
      typeof candidate.id !== "string" ||
      !isNotificationType(candidate.type) ||
      typeof candidate.message !== "string" ||
      (candidate.readAt !== null && typeof candidate.readAt !== "string") ||
      typeof candidate.createdAt !== "string"
    ) {
      return null;
    }
    notifications.push({
      id: candidate.id,
      type: candidate.type,
      message: candidate.message,
      readAt: candidate.readAt,
      createdAt: candidate.createdAt,
    });
  }

  return { notifications, unreadCount: value.unreadCount as number };
}

export function EmployeeNotificationsBell() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [notifications, setNotifications] = useState<EmployeeNotification[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refreshNotifications = useCallback(async () => {
    try {
      const response = await fetch("/api/employee/notifications", {
        cache: "no-store",
      });
      if (!response.ok) throw new Error("notification request failed");
      const parsed = parseNotifications(await response.json());
      if (!parsed) throw new Error("invalid notification response");
      setNotifications(parsed.notifications);
      setUnreadCount(parsed.unreadCount);
      setError(null);
    } catch {
      setError("Notifications are temporarily unavailable.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const initialLoad = window.setTimeout(() => {
      void refreshNotifications();
    }, 0);
    const interval = window.setInterval(() => {
      void refreshNotifications();
    }, 30_000);
    return () => {
      window.clearTimeout(initialLoad);
      window.clearInterval(interval);
    };
  }, [refreshNotifications]);

  const markAsRead = async (notificationId: string) => {
    const notification = notifications.find((item) => item.id === notificationId);
    if (!notification || notification.readAt) return;

    setNotifications((current) =>
      current.map((item) =>
        item.id === notificationId
          ? { ...item, readAt: new Date().toISOString() }
          : item
      )
    );
    setUnreadCount((current) => Math.max(0, current - 1));

    try {
      const response = await fetch("/api/employee/notifications", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ notificationId }),
      });
      if (!response.ok) throw new Error("mark-read request failed");
    } catch {
      await refreshNotifications();
      setError("The notification could not be marked as read.");
    }
  };

  const unreadLabel =
    unreadCount > 99 ? "99+" : String(unreadCount);

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((current) => !current)}
        className="relative inline-flex h-9 w-9 items-center justify-center rounded-lg border border-border text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus:outline-none focus:ring-2 focus:ring-primary"
        aria-label={`Notifications, ${unreadCount} unread`}
        aria-expanded={open}
        aria-controls="employee-notifications-panel"
        title="Notifications"
      >
        <Bell className="h-4.5 w-4.5" aria-hidden="true" />
        {unreadCount > 0 ? (
          <span className="absolute -right-1 -top-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-danger px-1 text-[9px] font-bold text-white">
            {unreadLabel}
          </span>
        ) : null}
      </button>

      {open ? (
        <section
          id="employee-notifications-panel"
          aria-label="Notifications"
          className="absolute right-0 top-12 z-50 w-[min(22rem,calc(100vw-2rem))] overflow-hidden rounded-xl border border-border bg-surface shadow-xl"
        >
          <div className="flex items-center justify-between border-b border-border px-4 py-3">
            <h2 className="text-sm font-semibold text-foreground">Notifications</h2>
            <span className="text-xs text-muted-foreground">
              {unreadCount} unread
            </span>
          </div>

          {error ? (
            <p role="status" className="px-4 py-3 text-xs text-danger">
              {error}
            </p>
          ) : null}

          {loading ? (
            <div className="flex items-center gap-2 px-4 py-5 text-xs text-muted-foreground">
              <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />
              Loading notifications...
            </div>
          ) : notifications.length === 0 ? (
            <p className="px-4 py-5 text-xs text-muted-foreground">
              No notifications yet.
            </p>
          ) : (
            <ul className="max-h-96 divide-y divide-border overflow-y-auto">
              {notifications.map((notification) => (
                <li key={notification.id}>
                  {notification.type === "ai_task_approval_pending" ? (
                    <Link
                      href="/approvals"
                      onClick={(event) => {
                        event.preventDefault();
                        void markAsRead(notification.id).finally(() => {
                          setOpen(false);
                          router.push("/approvals");
                        });
                      }}
                      className={`block px-4 py-3 transition-colors hover:bg-muted ${
                        notification.readAt ? "opacity-70" : ""
                      }`}
                    >
                      <NotificationContent notification={notification} />
                    </Link>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void markAsRead(notification.id)}
                      className={`block w-full px-4 py-3 text-left transition-colors hover:bg-muted ${
                        notification.readAt ? "opacity-70" : ""
                      }`}
                    >
                      <NotificationContent notification={notification} />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}

          <button
            type="button"
            onClick={() => void refreshNotifications()}
            className="flex w-full items-center justify-center gap-2 border-t border-border px-4 py-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <Check className="h-3.5 w-3.5" aria-hidden="true" />
            Refresh notifications
          </button>
        </section>
      ) : null}
    </div>
  );
}

function NotificationContent({
  notification,
}: {
  notification: EmployeeNotification;
}) {
  return (
    <div className="flex items-start gap-3">
      <span
        className={`mt-1 h-2 w-2 shrink-0 rounded-full ${
          notification.readAt ? "bg-border" : "bg-primary"
        }`}
        aria-hidden="true"
      />
      <span className="min-w-0 flex-1">
        <span className="block text-xs leading-relaxed text-foreground">
          {notification.message}
        </span>
        <time
          dateTime={notification.createdAt}
          className="mt-1 block text-[10px] text-muted-foreground"
        >
          {new Date(notification.createdAt).toLocaleString()}
        </time>
      </span>
    </div>
  );
}
