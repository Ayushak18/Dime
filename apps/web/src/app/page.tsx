"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { NotificationBell, useNotifications } from "../trading/notifications";
import { usePortfolio } from "../trading/account";
import { X } from "lucide-react";
import { useWatchlist } from "../markets/use-watchlist";
import { Dashboard } from "../markets/dashboard";
import {
  auth,
  currentUser,
  useMarket,
  v2,
  type Account,
} from "../markets/use-market";

// Keep the server-rendered sign-in button disabled until React can handle clicks.
const subscribe = () => () => {};
const clientReady = () => true;
const serverReady = () => false;

function LiveDashboard({
  user,
  onExit,
}: {
  user: Account;
  onExit: () => void;
}) {
  const trading = usePortfolio(user.id, onExit);
  const watchlist = useWatchlist(user.id);
  const inbox = useNotifications(user.id, onExit, trading.refresh);
  const { stocks, status } = useMarket(user, onExit, inbox.sync);
  const [error, setError] = useState(false);
  return (
    <Dashboard
      trading={trading}
      watchlist={watchlist}
      stocks={stocks}
      status={status}
      accountId={user.id}
      accountControl={
        <>
          <NotificationBell {...inbox} />
          <details className="account">
            <summary aria-label="Account">
              {user.email.slice(0, 2).toUpperCase()}
            </summary>
            <div>
              <span>{user.email}</span>
              {v2 && <small>V2 · Paper trading</small>}
              {error && <p role="alert">Logout failed. Please retry.</p>}
              <button
                onClick={async () => {
                  try {
                    await auth("logout");
                    onExit();
                  } catch {
                    setError(true);
                  }
                }}
              >
                Sign out
              </button>
            </div>
          </details>
        </>
      }
    />
  );
}

export default function Home() {
  const [user, setUser] = useState<Account>();
  const [signup, setSignup] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const hydrated = useSyncExternalStore(subscribe, clientReady, serverReady);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    let active = true;
    if (localStorage.getItem("dime:signed-in")) {
      currentUser()
        .then((account) => {
          if (active) setUser(account);
        })
        .catch(() => {});
    }
    return () => {
      active = false;
    };
  }, []);
  const exit = useCallback(() => {
    localStorage.removeItem("dime:signed-in");
    setUser(undefined);
  }, []);

  if (user) return <LiveDashboard key={user.id} user={user} onExit={exit} />;
  return (
    <>
      <Dashboard
        accountControl={
          <button
            className="signin"
            disabled={!hydrated}
            onClick={() => {
              setError("");
              dialog.current?.showModal();
            }}
          >
            Sign in
          </button>
        }
      />
      <dialog ref={dialog} aria-labelledby="auth-title">
        <button
          aria-label="Close"
          className="close"
          onClick={() => dialog.current?.close()}
        >
          <X size={19} />
        </button>
        <h2 id="auth-title">
          {signup ? "Create your account" : "Sign in to Dime"}
        </h2>
        <p>
          Follow the simulator’s live prices and sync your watchlist across
          devices.
        </p>
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            const credentials = {
              email: String(form.get("email")).trim(),
              password: String(form.get("password")),
            };
            setBusy(true);
            setError("");
            try {
              if (signup) await auth("signup", credentials);
              const account = await auth("login", credentials);
              if (account) {
                localStorage.setItem("dime:signed-in", "1");
                setUser(account);
              }
            } catch (e) {
              setError(
                e instanceof Error &&
                  !(e instanceof TypeError || e instanceof DOMException)
                  ? e.message
                  : "Could not reach the API. Check that Dime is running.",
              );
            } finally {
              setBusy(false);
            }
          }}
        >
          <label>
            Email
            <input type="email" name="email" autoComplete="email" required />
          </label>
          <label>
            Password
            <input
              type="password"
              name="password"
              autoComplete={signup ? "new-password" : "current-password"}
              required
            />
          </label>
          {error && <p role="alert">{error}</p>}
          <button disabled={busy} className="primary">
            {busy ? "Connecting…" : signup ? "Create account" : "Sign in"}
          </button>
        </form>
        <button
          disabled={busy}
          className="switch"
          onClick={() => {
            setSignup(!signup);
            setError("");
          }}
        >
          {signup ? "Already registered? Sign in" : "Create an account"}
        </button>
      </dialog>
    </>
  );
}
