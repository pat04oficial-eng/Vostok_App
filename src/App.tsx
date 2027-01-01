import { useEffect, useState } from "react";
import { getAuthStatus, logout, type AuthStatus } from "./auth/api";
import { AuthScreen } from "./auth/AuthScreen";
import "./App.css";

function App() {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getAuthStatus().then(setStatus, (e) => setError(String(e)));
  }, []);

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
    <main className="screen">
      <section className="card">
        <h1>Hola, {status.user.username}</h1>
        <button
          type="button"
          onClick={() =>
            logout().then(
              () => setStatus({ hasUsers: true, user: null }),
              (e) => setError(String(e)),
            )
          }
        >
          Cerrar sesión
        </button>
      </section>
    </main>
  );
}

export default App;
