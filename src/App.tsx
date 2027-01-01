import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { getAuthStatus, logout, type AuthStatus } from "./auth/api";
import { AuthScreen } from "./auth/AuthScreen";
import { TopBar } from "./TopBar";
import type { Vault } from "./vaults/api";
import { VaultScreen } from "./vaults/VaultScreen";
import "./App.css";

// El editor solo se carga al abrir una bóveda: así el inicio sigue siendo inmediato.
const Workspace = lazy(() => import("./nodes/Workspace"));

function App() {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [vault, setVault] = useState<Vault | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tools, setTools] = useState<HTMLDivElement | null>(null);
  const leaveVault = useRef<() => Promise<boolean>>(async () => true);

  useEffect(() => {
    getAuthStatus().then(setStatus, (e) => setError(String(e)));
  }, []);

  async function changeVault() {
    if (await leaveVault.current()) setVault(null);
  }

  async function closeSession() {
    if (!(await leaveVault.current())) return;
    try {
      await logout();
      setVault(null);
      setStatus({ hasUsers: true, user: null });
    } catch (e) {
      setError(String(e));
    }
  }

  if (error) {
    return (
      <main className="screen">
        <p className="error" role="alert">
          {error}
        </p>
      </main>
    );
  }

  if (!status) return null;

  if (!status.user) {
    return (
      <AuthScreen
        initialMode={status.hasUsers ? "login" : "register"}
        onAuthenticated={(user) => setStatus({ hasUsers: true, user })}
      />
    );
  }

  return (
    <div className="shell">
      <TopBar
        username={status.user.username}
        vaultName={vault?.name}
        onChangeVault={() => void changeVault()}
        onLogout={() => void closeSession()}
        toolsRef={setTools}
      />
      {vault ? (
        <Suspense>
          <Workspace
            key={vault.id}
            vault={vault}
            toolbar={tools}
            leaveRef={leaveVault}
            onChangeVault={() => void changeVault()}
          />
        </Suspense>
      ) : (
        <main className="content">
          <section className="card wide">
            <VaultScreen onOpen={setVault} />
          </section>
        </main>
      )}
    </div>
  );
}

export default App;
