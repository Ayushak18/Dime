import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import {
  Bell,
  CheckCheck,
  CircleCheck,
  CircleX,
  Clock3,
  ShieldAlert,
  Zap,
  X,
} from "lucide-react";
import { Unauthorized } from "../markets/use-market";
import { request } from "./account";

const kinds = {
  FILLED: ["Order filled", CircleCheck],
  PARTIAL: ["Partially filled", Clock3],
  TRIGGERED: ["Stop triggered", Zap],
  CANCELLED: ["Order cancelled", CircleX],
  FAILED: ["Order execution failed", ShieldAlert],
} as const;
type Alert = {
  id: string;
  kind: keyof typeof kinds;
  message: string;
  occurredAt: string;
  readAt: string | null;
};
type Inbox = { unread: number; items: Alert[] };

export function useNotifications(
  account: string,
  expire: () => void,
  refresh: () => void,
) {
  const [data, setData] = useState<Inbox>();
  const [error, setError] = useState(false);
  const [toast, setToast] = useState<Alert>();
  const version = useRef<symbol | null>(null);
  const newest = useRef<string | undefined>(undefined);
  const pending = useRef(new Set<string>());
  const refreshTrading = useEffectEvent(refresh);
  const load = useCallback(
    async (id?: string) => {
      if (id) pending.current.add(id);
      const current = Symbol();
      version.current = current;
      try {
        const inbox = await request<Inbox>(account, "/notifications");
        if (current !== version.current) return;
        if (!Array.isArray(inbox?.items)) throw new Error();
        const next = inbox.items[0]?.id ?? "";
        const live = inbox.items.find(
          (item) => pending.current.has(item.id) && !item.readAt,
        );
        pending.current.clear();
        if (live && newest.current !== next) setToast(live);
        newest.current = next;
        setData(inbox);
        setError(false);
      } catch (e) {
        if (current !== version.current) return;
        if (e instanceof Unauthorized) expire();
        else setError(true);
      }
    },
    [account, expire],
  );

  useEffect(() => {
    function reload() {
      void load();
    }
    reload();
    const timer = setInterval(reload, 60000);
    window.addEventListener("focus", reload);
    return () => {
      version.current = null;
      clearInterval(timer);
      window.removeEventListener("focus", reload);
    };
  }, [load]);
  const latestId = data?.items[0]?.id;
  useEffect(() => {
    if (latestId) refreshTrading();
  }, [latestId]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(undefined), 5500);
    return () => clearTimeout(timer);
  }, [toast]);

  async function mark(id: string) {
    try {
      await request(account, "/notifications/" + id + "/read", "PATCH");
      await load();
    } catch (e) {
      if (e instanceof Unauthorized) expire();
      else setError(true);
    }
  }
  return {
    data,
    error,
    toast,
    dismiss: () => setToast(undefined),
    mark,
    sync: load,
  };
}

function Summary({ item }: { item: Alert }) {
  const [title, Icon] = kinds[item.kind];
  return (
    <>
      <span className={"alert-icon " + item.kind}>
        <Icon size={18} />
      </span>
      <span className="alert-copy">
        <strong>{title}</strong>
        <span>{item.message}</span>
        <time dateTime={item.occurredAt}>
          {new Date(item.occurredAt).toLocaleString("en-US", {
            month: "short",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
          })}
        </time>
      </span>
    </>
  );
}

type Props = ReturnType<typeof useNotifications>;
export function NotificationBell({
  data,
  error,
  toast,
  dismiss,
  mark,
  sync,
}: Props) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const bell = useRef<HTMLButtonElement>(null);
  const unread = data?.unread ?? 0;
  useEffect(() => {
    if (!open) return;
    function outside(e: Event) {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    }
    function close(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setOpen(false);
        bell.current?.focus();
      }
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", close);
    };
  }, [open]);
  return (
    <div className="alerts" ref={root}>
      <button
        className="bell"
        ref={bell}
        aria-label={"Notifications, " + unread + " unread"}
        aria-expanded={open}
        onClick={() => {
          if (!open) {
            dismiss();
            void sync();
          }
          setOpen(!open);
        }}
      >
        <Bell size={21} />
        {unread > 0 && <span>{unread > 99 ? "99+" : unread}</span>}
      </button>
      {open && (
        <section className="alert-panel" aria-label="Trade notifications">
          <div className="alert-head">
            <h2>Notifications</h2>
            {unread > 0 && (
              <button onClick={() => mark("all")}>
                <CheckCheck size={16} /> Mark all as read
              </button>
            )}
          </div>
          {error && (
            <p role="alert">
              Couldn’t sync notifications.{" "}
              <button onClick={() => sync()}>Retry</button>
            </p>
          )}
          {!data && !error && <p>Loading notifications…</p>}
          {data && !data.items.length && <p>No trade notifications yet.</p>}
          {data?.items.map((item) => (
            <div className="alert-row" key={item.id} data-unread={!item.readAt}>
              <Summary item={item} />
              {!item.readAt && (
                <button
                  title="Mark as read"
                  aria-label={"Mark as read: " + item.message}
                  onClick={() => mark(item.id)}
                >
                  <span />
                </button>
              )}
            </div>
          ))}
        </section>
      )}
      {toast && !open && (
        <div className="alert-toast" role="status">
          <Summary item={toast} />
          <button aria-label="Dismiss notification" onClick={dismiss}>
            <X size={17} />
          </button>
        </div>
      )}
    </div>
  );
}
