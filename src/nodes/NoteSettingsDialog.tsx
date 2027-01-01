import { useState } from "react";
import { Dialog } from "../ui/Dialog";
import type { VaultNode } from "./api";
import { cleanPath, dailyPath, NOTE_SETTINGS, type NoteSettings } from "./daily";
import { templatesIn } from "./TemplatePicker";

type Props = {
  settings: NoteSettings;
  nodes: VaultNode[];
  folders: string[];
  onSave: (settings: NoteSettings) => void;
  onClose: () => void;
};

export function NoteSettingsDialog({ settings, nodes, folders, onSave, onClose }: Props) {
  const [daily, setDaily] = useState(settings.daily);
  const [templates, setTemplates] = useState(settings.templates);
  const options = templatesIn(nodes, cleanPath(templates));
  const example = dailyPath(daily, new Date()).replace(/\.md$/, "");
  const valid = !/[<>:"|?*[\]#^]/.test(example);

  return (
    <Dialog
      confirm="Guardar"
      disabled={!valid}
      onConfirm={() =>
        onSave({
          daily: { ...daily, folder: cleanPath(daily.folder), format: daily.format.trim() || NOTE_SETTINGS.daily.format },
          templates: cleanPath(templates) || NOTE_SETTINGS.templates,
        })
      }
      onClose={onClose}
    >
      <div className="note-settings">
        <h2 id="question">Notas diarias y plantillas</h2>
        <datalist id="vault-folders">
          {folders.map((folder) => (
            <option key={folder} value={folder} />
          ))}
        </datalist>
        <label>
          Carpeta de las notas diarias
          <input
            name="daily-folder"
            list="vault-folders"
            placeholder="Raíz de la bóveda"
            autoComplete="off"
            value={daily.folder}
            onChange={(e) => setDaily({ ...daily, folder: e.target.value })}
          />
        </label>
        <label>
          Formato de la fecha
          <input
            name="daily-format"
            autoComplete="off"
            spellCheck={false}
            placeholder={NOTE_SETTINGS.daily.format}
            aria-describedby="daily-example"
            value={daily.format}
            onChange={(e) => setDaily({ ...daily, format: e.target.value })}
          />
        </label>
        <p id="daily-example" className={valid ? "hint" : "error"}>
          {valid ? `La de hoy será: ${example}` : 'La fecha no puede llevar < > : " | ? * [ ] # ^'}
        </p>
        <label>
          Carpeta de las plantillas
          <input
            name="templates"
            list="vault-folders"
            placeholder={NOTE_SETTINGS.templates}
            autoComplete="off"
            value={templates}
            onChange={(e) => setTemplates(e.target.value)}
          />
        </label>
        <label>
          Plantilla de la nota diaria
          <select
            name="daily-template"
            value={daily.template}
            onChange={(e) => setDaily({ ...daily, template: e.target.value })}
          >
            <option value="">Ninguna: empieza en blanco</option>
            {/* La elegida puede estar en otra carpeta, o no existir ya. */}
            {daily.template && !options.some(({ path }) => path === daily.template) && (
              <option value={daily.template}>{daily.template.replace(/\.md$/, "")}</option>
            )}
            {options.map(({ id, path, title }) => (
              <option key={id} value={path}>
                {title}
              </option>
            ))}
          </select>
        </label>
        <p className="hint">
          Formato: YYYY año, MM mes, MMMM su nombre, DD día, dddd su nombre. Lo que va entre [corchetes] se copia tal
          cual, y una / reparte las notas en carpetas. En las plantillas se rellenan {"{{título}}, {{fecha}} y {{hora}}"}.
        </p>
      </div>
    </Dialog>
  );
}
