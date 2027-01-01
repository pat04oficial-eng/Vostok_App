import { useState } from "react";
import { createVault, pickVaultFolder, type Vault } from "./api";

type Props = {
  onCreated: (vault: Vault) => void;
  onCancel?: () => void;
};

export function CreateVaultForm({ onCreated, onCancel }: Props) {
  const [name, setName] = useState("");
  const [path, setPath] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function chooseFolder() {
    setBusy(true);
    setError(null);
    try {
      const picked = await pickVaultFolder();
      if (picked) {
        setPath(picked);
        // Sugiere el nombre de la carpeta si aún no se ha escrito otro.
        setName((current) => current || (picked.split(/[\\/]/).filter(Boolean).pop() ?? ""));
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function submit() {
    if (!path) {
      setError("Elige la carpeta donde se guardarán los archivos.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      onCreated(await createVault(name, path));
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <label>
        Nombre de la bóveda
        <input
          name="vault-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={60}
          autoComplete="off"
          autoFocus
          required
        />
      </label>

      <div className="field">
        <span id="folder-label">Carpeta</span>
        <div className="folder">
          <output aria-labelledby="folder-label" className={path ? "path" : "path empty"}>
            {path ?? "Ninguna carpeta elegida"}
          </output>
          <button type="button" disabled={busy} onClick={() => void chooseFolder()}>
            Elegir carpeta…
          </button>
        </div>
      </div>

      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}

      <div className="actions">
        {onCancel && (
          <button type="button" disabled={busy} onClick={onCancel}>
            Cancelar
          </button>
        )}
        <button type="submit" className="primary" disabled={busy}>
          Crear bóveda
        </button>
      </div>
    </form>
  );
}
