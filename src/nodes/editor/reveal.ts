import { StateEffect, StateField, type EditorState, type Transaction } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";

/** Llegaron trozos nuevos: hay que volver a dibujar. */
export const redraw = StateEffect.define<null>();
const setFocused = StateEffect.define<boolean>();
const setPressed = StateEffect.define<boolean>();

const pointer = StateField.define<{ focused: boolean; pressed: boolean }>({
  create: () => ({ focused: false, pressed: false }),
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setFocused)) value = { ...value, focused: effect.value };
      if (effect.is(setPressed)) value = { ...value, pressed: effect.value };
    }
    return value;
  },
});

/** El cursor está en ese tramo: se enseña su Markdown, para poder cambiarlo. */
export const isRevealed = (state: EditorState, from: number, to: number) =>
  state.field(pointer).focused && state.selection.ranges.some((range) => range.from <= to && range.to >= from);

/** Con el botón del ratón pulsado no se muestra ni se oculta nada, o el texto se movería debajo. */
export const isPressed = (state: EditorState) => state.field(pointer).pressed;

/** Cambió algo que decide qué se ve con formato. */
export const isAffected = ({ startState, state, selection, effects }: Transaction) =>
  selection !== undefined ||
  startState.field(pointer, false) !== state.field(pointer) ||
  effects.some((effect) => effect.is(redraw));

export const updateFocus = (view: EditorView) => view.dispatch({ effects: setFocused.of(view.hasFocus) });

const releases = ViewPlugin.define((view) => {
  const release = () => {
    if (isPressed(view.state)) view.dispatch({ effects: setPressed.of(false) });
  };
  const events = ["mouseup", "dragend", "blur"];
  events.forEach((event) => window.addEventListener(event, release));
  return { destroy: () => events.forEach((event) => window.removeEventListener(event, release)) };
});

export const press = (view: EditorView) => view.dispatch({ effects: setPressed.of(true) });

export const revealing = [
  pointer,
  releases,
  EditorView.focusChangeEffect.of((_, focused) => setFocused.of(focused)),
];
