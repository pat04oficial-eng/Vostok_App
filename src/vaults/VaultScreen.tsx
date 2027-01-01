import { useEffect, useState } from "react";
import { listVaults, openVault, type Vault } from "./api";
import { CreateVaultForm } from "./CreateVaultForm";

type Props = { onOpen: (vault: Vault) => void };

export function VaultScreen({ onOpen }: Props) {
  const [vaults, setVaults] = useState<Vault[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = () => listVaults().then(setVaults, (e) => setError(String(e)));

  useEffect(() => {
    void refresh();
  }, []);

  async function open(vault: Vault) {
    setError(null);
    try {
      onOpen(await openVault(vault.id));
    } catch (e) {
      setError(String(e));
      void refresh();
    }
  }

  const alert = error && (
    <p className="error" role="alert">
      {error}
    </p>
  );

  if (!vaults) return alert;

  if (creating || vaults.length === 0) {
    return (
      <>
        <header>
          <h1>{vaults.length === 0 ? "Crea tu primera bóveda" : "Nueva bóveda"}</h1>
          <p className="hint">Una bóveda es una carpeta de tu equipo donde se guardarán tus archivos.</p>
        </header>
        <CreateVaultForm
          onCreated={onOpen}
          onCancel={vaults.length > 0 ? () => setCreating(false) : undefined}
        />
      </>
    );
  }

  return (
    <>
      <header className="title-row">
        <h1>Tus bóvedas</h1>
        <button
          type="button"
          className="primary"
          onClick={() => {
            setError(null);
            setCreating(true);
          }}
        >
          Nueva bóveda
        </button>
      </header>
      {alert}
      <ul className="vaults">
        {vaults.map((vault) => (
          <li key={vault.id}>
            <button type="button" onClick={() => void open(vault)}>
              <strong>{vault.name}</strong>
              <span className="path">{vault.path}</span>
              {!vault.available && <span className="error">Carpeta no encontrada</span>}
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}
