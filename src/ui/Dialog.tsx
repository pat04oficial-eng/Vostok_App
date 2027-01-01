import { useEffect, useRef, type ReactNode } from "react";

type Props = {
  /** Texto del botón que confirma. */
  confirm: string;
  onConfirm: () => void;
  /** Falta algo para poder confirmar. */
  disabled?: boolean;
  onClose: () => void;
  children: ReactNode;
};

/** Pregunta que bloquea la ventana hasta responderla. Se abre al montarse. */
export function Dialog({ confirm, onConfirm, disabled, onClose, children }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current!.showModal(), []);

  return (
    <dialog ref={dialog} aria-labelledby="question" onClose={onClose}>
      <form method="dialog">
        {children}
        <div className="actions">
          <button type="button" onClick={() => dialog.current!.close()}>
            Cancelar
          </button>
          <button className="primary" disabled={disabled} onClick={onConfirm}>
            {confirm}
          </button>
        </div>
      </form>
    </dialog>
  );
}
