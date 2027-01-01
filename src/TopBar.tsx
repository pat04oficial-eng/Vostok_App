import type { Ref } from "react";

type Props = {
  username: string;
  /** Sin bóveda abierta se muestra el nombre de la app. */
  vaultName?: string;
  onChangeVault: () => void;
  onLogout: () => void;
  /** Hueco para los botones de la bóveda abierta. */
  toolsRef: Ref<HTMLDivElement>;
};

export function TopBar({ username, vaultName, onChangeVault, onLogout, toolsRef }: Props) {
  return (
    <header className="topbar">
      {vaultName ? (
        <>
          <h1 className="topbar-title" title={vaultName}>
            {vaultName}
          </h1>
          <button
            type="button"
            className="icon-button"
            title="Cambiar de bóveda"
            aria-label="Cambiar de bóveda"
            onClick={onChangeVault}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M4 8h15M15 4l4 4-4 4M20 16H5M9 12l-4 4 4 4" />
            </svg>
          </button>
        </>
      ) : (
        <span className="topbar-title">Vostok</span>
      )}
      {/* Los nombres de usuario no admiten espacios: "ana_maria" se muestra como "ana maria". */}
      <span className="topbar-user">{username.replace(/_/g, " ").trim() || username}</span>
      <div ref={toolsRef} className="topbar-tools" />
      <button type="button" onClick={onLogout}>
        Cerrar sesión
      </button>
    </header>
  );
}
