import { useState } from "react";
import { login, register, type User } from "./api";

type Mode = "login" | "register";

type Props = {
  initialMode: Mode;
  onAuthenticated: (user: User) => void;
};

export function AuthScreen({ initialMode, onAuthenticated }: Props) {
  const [mode, setMode] = useState<Mode>(initialMode);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const registering = mode === "register";
  const passwordType = showPassword ? "text" : "password";

  function changeMode(next: Mode) {
    setMode(next);
    setPassword("");
    setConfirmation("");
    setError(null);
  }

  async function submit() {
    if (registering && password !== confirmation) {
      setError("Las contraseñas no coinciden.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      onAuthenticated(await (registering ? register : login)(username, password));
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  }

  return (
    <main className="screen">
      <section className="card">
        <h1>Vostok</h1>

        <div className="modes" role="group" aria-label="Acceso">
          <button type="button" aria-pressed={!registering} disabled={busy} onClick={() => changeMode("login")}>
            Iniciar sesión
          </button>
          <button type="button" aria-pressed={registering} disabled={busy} onClick={() => changeMode("register")}>
            Crear cuenta
          </button>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <label>
            Usuario
            <input
              name="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              autoFocus
              required
            />
          </label>

          <label>
            Contraseña
            <input
              name="password"
              type={passwordType}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete={registering ? "new-password" : "current-password"}
              aria-describedby={registering ? "password-hint" : undefined}
              required
            />
          </label>

          {registering && (
            <>
              <p id="password-hint" className="hint">
                Mínimo 8 caracteres.
              </p>
              <label>
                Repite la contraseña
                <input
                  name="confirmation"
                  type={passwordType}
                  value={confirmation}
                  onChange={(e) => setConfirmation(e.target.value)}
                  autoComplete="new-password"
                  required
                />
              </label>
            </>
          )}

          <label className="check">
            <input type="checkbox" checked={showPassword} onChange={(e) => setShowPassword(e.target.checked)} />
            Mostrar contraseña
          </label>

          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}

          <button type="submit" className="primary" disabled={busy}>
            {registering ? "Crear cuenta" : "Iniciar sesión"}
          </button>
        </form>

        {registering && (
          <p className="hint">
            La cuenta se guarda solo en este equipo. Si olvidas la contraseña, no se puede recuperar.
          </p>
        )}
      </section>
    </main>
  );
}
