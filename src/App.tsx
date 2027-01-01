import { useEffect, useState } from "react";
import { getAuthStatus, logout, type AuthStatus } from "./auth/api";
import { AuthScreen } from "./auth/AuthScreen";
import { TopBar } from "./TopBar";
import type { Vault } from "./vaults/api";
import { VaultScreen } from "./vaults/VaultScreen";
import "./App.css";

function App() {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [vault, setVault] = useState<Vault | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getAuthStatus().then(setStatus, (e) => setError(String(e)));
  }, []);

  async function closeSession() {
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
        onChangeVault={() => setVault(null)}
        onLogout={() => void closeSession()}
      />
      <main className="content">
        {vault ? (
          <div className="empty">
            <p>Los archivos de esta bóveda se guardan en:</p>
            <p className="path">{vault.path}</p>
          </div>
        ) : (
          <section className="card wide">
            <VaultScreen onOpen={setVault} />
          </section>
        )}
      </main>
    </div>
  );
}

export default App;
