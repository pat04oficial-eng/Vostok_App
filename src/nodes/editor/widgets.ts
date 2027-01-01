import { EditorView, WidgetType } from "@codemirror/view";
import { complete, renderMath } from "../page";

/** Los clics llegan al editor: así se puede poner el cursor ahí y ver su Markdown. */
abstract class Widget extends WidgetType {
  ignoreEvent() {
    return false;
  }
}

export class MathWidget extends Widget {
  constructor(
    readonly formula: string,
    readonly display: boolean,
  ) {
    super();
  }
  eq(other: MathWidget) {
    return other.formula === this.formula && other.display === this.display;
  }
  toDOM() {
    const element = document.createElement(this.display ? "div" : "span");
    element.className = this.display ? "cm-math cm-block" : "cm-math";
    renderMath(element, this.formula, this.display);
    return element;
  }
}

/** Un trozo de la nota como se ve al leer. */
export class PartWidget extends Widget {
  constructor(
    readonly content: Node,
    readonly vaultPath: string,
    readonly block: boolean,
  ) {
    super();
  }
  eq(other: PartWidget) {
    return other.content === this.content && other.block === this.block;
  }
  toDOM(view: EditorView) {
    const element = document.createElement(this.block ? "div" : "span");
    element.className = this.block ? "cm-part cm-block" : "cm-part";
    element.append(this.content.cloneNode(true));
    complete(element, this.vaultPath);
    // El alto no se sabe hasta que se carga.
    for (const image of element.querySelectorAll("img")) image.onload = () => view.requestMeasure();
    return element;
  }
}

export class CheckboxWidget extends Widget {
  constructor(readonly checked: boolean) {
    super();
  }
  eq(other: CheckboxWidget) {
    return other.checked === this.checked;
  }
  toDOM() {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "cm-task";
    input.checked = this.checked;
    input.ariaLabel = this.checked ? "Hecha" : "Pendiente";
    return input;
  }
}

/** Un adorno sin nada que decir: la viñeta de una lista o una línea de separación. */
export class ShapeWidget extends Widget {
  constructor(
    readonly name: string,
    readonly text = "",
  ) {
    super();
  }
  eq(other: ShapeWidget) {
    return other.name === this.name;
  }
  toDOM() {
    const element = document.createElement("span");
    element.className = this.name;
    element.textContent = this.text;
    return element;
  }
}
